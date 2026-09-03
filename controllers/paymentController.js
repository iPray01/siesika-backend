const crypto = require('crypto');
const db = require('../config/db');
const paystack = require('../utils/paystack');
const { DEPOSIT_FEE_PERCENT, WITHDRAWAL_FEE_FLAT } = require('../config/fees');
const { isValidAmount, MAX_TRANSACTION_AMOUNT, clampInt } = require('../utils/validators');
const { readIdempotencyKey, findByIdempotencyKey, isIdempotencyConflict } = require('../utils/idempotency');
const { sendSms } = require('../utils/sms');
const { OTP_VALIDITY_MS, generateOtp } = require('../utils/otp');
const logger = require('../utils/logger');

const round2 = (n) => Math.round(Number(n) * 100) / 100;

const replayResponse = (tx) => ({
  success: true,
  message: 'Duplicate request — returning the original result for this Idempotency-Key.',
  replayed: true,
  data: {
    id: tx.id,
    reference: tx.gateway_reference,
    amount: tx.amount,
    gateway_fee: tx.gateway_fee,
    status: tx.status,
    failure_reason: tx.failure_reason,
    created_at: tx.created_at,
  },
});

/**
 * Submit the OTP Paystack itself sends for some Ghana MoMo charges — step 2 of a deposit
 * that came back from initializeDeposit with gateway_status: 'send_otp'. Found live: a real
 * deposit got stuck here because nothing in this codebase called this Paystack endpoint at all.
 * Settlement itself still only ever happens via the charge.success/charge.failed webhook
 * (settleDeposit, unchanged) — this call just tells Paystack to proceed with the charge.
 * POST /api/v1/payments/deposit/submit-otp
 */
const submitDepositOtp = async (req, res) => {
  try {
    const userId = req.user.id;
    const { reference, otp } = req.body;

    if (!reference || !otp) {
      return res.status(400).json({ success: false, message: 'reference and otp are required.' });
    }

    const txResult = await db.query(
      `SELECT user_id, status, tx_type FROM transactions WHERE gateway_reference = $1`,
      [reference]
    );
    if (txResult.rows.length === 0 || txResult.rows[0].user_id !== userId || txResult.rows[0].tx_type !== 'momo_deposit') {
      return res.status(404).json({ success: false, message: 'Deposit not found.' });
    }
    if (txResult.rows[0].status !== 'pending') {
      return res.status(400).json({ success: false, message: 'This deposit is no longer awaiting an OTP.' });
    }

    const otpResponse = await paystack.submitChargeOtp({ otp, reference });

    if (!otpResponse.ok) {
      req.log.error(
        { gatewayStatus: otpResponse.status, gateway: otpResponse.data },
        'Paystack Submit Charge OTP Failed'
      );
      return res.status(502).json({
        success: false,
        message: 'Failed to submit the OTP to the payment gateway.',
        gateway: otpResponse.data,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'OTP submitted. The deposit settles once the gateway confirms the transaction.',
      data: {
        reference,
        gateway_status: otpResponse.data.data && otpResponse.data.data.status,
        display_text: (otpResponse.data.data && otpResponse.data.data.display_text) || null,
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Submit Deposit OTP Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Initialize a MoMo deposit into the caller's Personal Susu vault
 * POST /api/v1/payments/deposit/initialize
 */
const initializeDeposit = async (req, res) => {
  try {
    const userId = req.user.id;
    const { amount } = req.body;

    if (!isValidAmount(amount)) {
      return res.status(400).json({ success: false, message: `A deposit amount between 0 and ${MAX_TRANSACTION_AMOUNT} is required.` });
    }
    const requestedAmount = round2(amount);

    const { key: idempotencyKey, error: idempotencyError } = readIdempotencyKey(req);
    if (idempotencyError) {
      return res.status(400).json({ success: false, message: idempotencyError });
    }
    if (idempotencyKey) {
      const existing = await findByIdempotencyKey(userId, idempotencyKey);
      if (existing.rows.length > 0) {
        return res.status(200).json(replayResponse(existing.rows[0]));
      }
    }

    const vaultResult = await db.query(
      `SELECT id FROM vaults WHERE created_by = $1 AND v_type = 'personal'`,
      [userId]
    );
    if (vaultResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Create a personal vault before depositing.' });
    }
    const vaultId = vaultResult.rows[0].id;

    const userResult = await db.query(
      `SELECT phone_number, momo_network, email FROM users WHERE id = $1`,
      [userId]
    );
    const user = userResult.rows[0];

    const gatewayFee = round2(requestedAmount * DEPOSIT_FEE_PERCENT);
    const totalCharge = round2(requestedAmount + gatewayFee);
    const reference = `DEP-${crypto.randomUUID()}`;
    // Paystack requires an email on every charge. Accounts registered before email
    // collection was added (or via an admin-created account) may still not have one, so
    // fall back to the same synthesized placeholder used since Sprint 02.
    const email = user.email || `${user.phone_number}@siesika.app`;

    const chargeResponse = await paystack.chargeMomo({
      email,
      amountCedis: totalCharge,
      phone: user.phone_number,
      momoNetwork: user.momo_network,
      reference,
    });

    if (!chargeResponse.ok) {
      // The 502 response already carries this in `gateway`, but that's only visible in
      // the client's own response — nothing about *why* Paystack rejected the charge was
      // previously logged server-side, making this undiagnosable from Vercel logs alone.
      req.log.error(
        { gatewayStatus: chargeResponse.status, gateway: chargeResponse.data },
        'Paystack Charge Failed'
      );
      return res.status(502).json({
        success: false,
        message: 'Failed to initialize MoMo deposit with the payment gateway.',
        gateway: chargeResponse.data,
      });
    }

    try {
      await db.query(
        `INSERT INTO transactions (user_id, destination_vault_id, amount, gateway_fee, tx_type, status, gateway_reference, idempotency_key)
         VALUES ($1, $2, $3, $4, 'momo_deposit', 'pending', $5, $6)`,
        [userId, vaultId, requestedAmount, gatewayFee, reference, idempotencyKey]
      );
    } catch (insertError) {
      if (isIdempotencyConflict(insertError)) {
        // Lost a race against a concurrent request carrying the same key — the Paystack
        // charge above already fired for real, which is an accepted cost of the race
        // (rare, and the charge itself is what the client asked for); what matters is
        // this response reflects the request that actually won and got persisted.
        const existing = await findByIdempotencyKey(userId, idempotencyKey);
        return res.status(200).json(replayResponse(existing.rows[0]));
      }
      throw insertError;
    }

    return res.status(200).json({
      success: true,
      message: 'MoMo deposit initialized. Approve the prompt on your phone to complete payment.',
      data: {
        reference,
        requested_amount: requestedAmount,
        gateway_fee: gatewayFee,
        total_charged: totalCharge,
        gateway_status: chargeResponse.data.data && chargeResponse.data.data.status,
        display_text: (chargeResponse.data.data && chargeResponse.data.data.display_text) || null,
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Initialize Deposit Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Request a withdrawal from the caller's Personal Susu vault — step 1 of 2. Validates the
 * amount and current balance, then sends an OTP that must be confirmed via confirmWithdrawal
 * before any money actually moves. No balance is reserved and no transaction is recorded yet.
 * POST /api/v1/vaults/personal/withdraw
 */
const requestWithdrawal = async (req, res) => {
  try {
    const userId = req.user.id;
    const { amount } = req.body;

    if (!isValidAmount(amount)) {
      return res.status(400).json({ success: false, message: `A withdrawal amount between 0 and ${MAX_TRANSACTION_AMOUNT} is required.` });
    }
    const requestedAmount = round2(amount);

    if (requestedAmount <= WITHDRAWAL_FEE_FLAT) {
      return res.status(400).json({
        success: false,
        message: `Withdrawal amount must exceed the GH₵${WITHDRAWAL_FEE_FLAT.toFixed(2)} gateway fee.`,
      });
    }

    // Read-only check — not locked/reserved here. The balance is re-checked (and actually
    // reserved) inside confirmWithdrawal's own DB transaction, since it can legitimately
    // change (or the OTP might never be confirmed at all) between this request and that one.
    const vaultResult = await db.query(
      `SELECT v.id AS vault_id, vm.contributed_amount AS balance, u.phone_number
       FROM vaults v
       JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = $1
       JOIN users u ON u.id = $1
       WHERE v.created_by = $1 AND v.v_type = 'personal'`,
      [userId]
    );
    if (vaultResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'No personal vault found.' });
    }
    const { balance, phone_number: phone } = vaultResult.rows[0];
    if (requestedAmount > Number(balance)) {
      return res.status(400).json({ success: false, message: 'Withdrawal exceeds available balance.' });
    }

    const otp = generateOtp();
    const otpExpiresAt = new Date(Date.now() + OTP_VALIDITY_MS);

    await db.query(
      `UPDATE users SET withdrawal_otp = $1, withdrawal_otp_expires = $2, withdrawal_pending_amount = $3 WHERE id = $4`,
      [otp, otpExpiresAt, requestedAmount, userId]
    );

    const smsMessage = `Your SieSika withdrawal confirmation code is: ${otp}. Confirms a GH₵${requestedAmount.toFixed(2)} withdrawal. It expires in 15 minutes. Do not share this code with anyone.`;
    const sandboxed = await sendSms(req.log, phone, smsMessage);

    return res.status(200).json({
      success: true,
      message: 'Enter the code sent to your phone to confirm this withdrawal.',
      data: {
        amount: requestedAmount,
        ...(sandboxed ? { sandbox_otp: otp } : {}),
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Request Withdrawal Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Confirm a previously requested withdrawal — step 2 of 2. Validates the OTP, then performs
 * the actual reserve-then-refund-on-failure flow against the *server-stored* pending amount
 * (never a client-supplied one, so a tampered/replayed amount can't slip through).
 * POST /api/v1/vaults/personal/withdraw/confirm
 */
const confirmWithdrawal = async (req, res) => {
  try {
    const userId = req.user.id;
    const { otp } = req.body;

    if (!otp) {
      return res.status(400).json({ success: false, message: 'OTP is required.' });
    }

    const { key: idempotencyKey, error: idempotencyError } = readIdempotencyKey(req);
    if (idempotencyError) {
      return res.status(400).json({ success: false, message: idempotencyError });
    }
    if (idempotencyKey) {
      const existing = await findByIdempotencyKey(userId, idempotencyKey);
      if (existing.rows.length > 0) {
        return res.status(200).json(replayResponse(existing.rows[0]));
      }
    }

    const userResult = await db.query(
      `SELECT full_name, phone_number, momo_network, withdrawal_otp, withdrawal_otp_expires, withdrawal_pending_amount
       FROM users WHERE id = $1`,
      [userId]
    );
    const user = userResult.rows[0];

    if (!user.withdrawal_otp || user.withdrawal_otp !== otp.trim().toUpperCase()) {
      return res.status(400).json({ success: false, message: 'Invalid or incorrect withdrawal code.' });
    }
    if (new Date() > new Date(user.withdrawal_otp_expires)) {
      return res.status(400).json({ success: false, message: 'Withdrawal code has expired. Request a new one.' });
    }

    const requestedAmount = Number(user.withdrawal_pending_amount);

    // Single-use: clear immediately so the same code can't confirm a second withdrawal, and a
    // replayed confirm call cleanly 400s ("Invalid or incorrect withdrawal code") instead of
    // withdrawing twice.
    await db.query(
      `UPDATE users SET withdrawal_otp = NULL, withdrawal_otp_expires = NULL, withdrawal_pending_amount = NULL WHERE id = $1`,
      [userId]
    );

    const reference = `WD-${crypto.randomUUID()}`;
    let vaultId;
    let idempotencyReplay = null;

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const vaultResult = await client.query(
        `SELECT v.id AS vault_id, vm.contributed_amount AS balance
         FROM vaults v
         JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = $1
         WHERE v.created_by = $1 AND v.v_type = 'personal'
         FOR UPDATE OF vm`,
        [userId]
      );

      if (vaultResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'No personal vault found.' });
      }

      const vault = vaultResult.rows[0];
      if (requestedAmount > Number(vault.balance)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'Withdrawal exceeds available balance.' });
      }

      vaultId = vault.vault_id;

      await client.query(
        `UPDATE vault_members SET contributed_amount = contributed_amount - $1
         WHERE vault_id = $2 AND user_id = $3`,
        [requestedAmount, vaultId, userId]
      );

      try {
        await client.query(
          `INSERT INTO transactions (user_id, source_vault_id, amount, gateway_fee, tx_type, status, gateway_reference, idempotency_key)
           VALUES ($1, $2, $3, $4, 'momo_withdrawal', 'pending', $5, $6)`,
          [userId, vaultId, requestedAmount, WITHDRAWAL_FEE_FLAT, reference, idempotencyKey]
        );
      } catch (insertError) {
        if (isIdempotencyConflict(insertError)) {
          // Lost a race against a concurrent request with the same key — undo the balance
          // reservation this attempt made and defer to whichever request actually persisted.
          await client.query('ROLLBACK');
          const existing = await findByIdempotencyKey(userId, idempotencyKey);
          idempotencyReplay = existing.rows[0];
        } else {
          throw insertError;
        }
      }

      if (!idempotencyReplay) {
        await client.query('COMMIT');
      }
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (idempotencyReplay) {
      return res.status(200).json(replayResponse(idempotencyReplay));
    }

    // Balance is now reserved for this payout. From here, any gateway failure must refund it.
    const netPayout = round2(requestedAmount - WITHDRAWAL_FEE_FLAT);

    const recipientResponse = await paystack.createTransferRecipient({
      name: user.full_name,
      phone: user.phone_number,
      momoNetwork: user.momo_network,
    });

    if (!recipientResponse.ok) {
      req.log.error(
        { gatewayStatus: recipientResponse.status, gateway: recipientResponse.data },
        'Paystack Create Transfer Recipient Failed'
      );
      await refundFailedDebit(reference, requestedAmount, vaultId, userId, recipientResponse.data && recipientResponse.data.message);
      return res.status(502).json({
        success: false,
        message: 'Failed to register payout recipient with the payment gateway.',
        gateway: recipientResponse.data,
      });
    }
    const recipientCode = recipientResponse.data.data.recipient_code;

    const transferResponse = await paystack.initiateTransfer({
      amountCedis: netPayout,
      recipientCode,
      reference,
      reason: 'SieSika Susu Withdrawal',
    });

    if (!transferResponse.ok) {
      req.log.error(
        { gatewayStatus: transferResponse.status, gateway: transferResponse.data },
        'Paystack Initiate Transfer Failed'
      );

      // Insufficient Paystack Balance is a temporary liquidity problem, not a permanently
      // invalid transfer — refunding it would undo a withdrawal the platform still owes the
      // user. Leave it reserved and pending; the payout-retry cron will pick it up (matched
      // by status='pending' AND gateway_transfer_code IS NULL) once the balance recovers.
      if (paystack.isInsufficientBalance(transferResponse.data)) {
        return res.status(200).json({
          success: true,
          message: 'Withdrawal accepted and queued — funds are temporarily unavailable at the gateway and will pay out automatically once available.',
          data: { reference, requested_amount: requestedAmount, gateway_fee: WITHDRAWAL_FEE_FLAT, net_payout: netPayout, queued: true },
        });
      }

      await refundFailedDebit(reference, requestedAmount, vaultId, userId, transferResponse.data && transferResponse.data.message);
      return res.status(502).json({
        success: false,
        message: 'Failed to initiate MoMo payout with the payment gateway.',
        gateway: transferResponse.data,
      });
    }

    await db.query(
      `UPDATE transactions SET gateway_transfer_code = $1 WHERE gateway_reference = $2`,
      [transferResponse.data.data && transferResponse.data.data.transfer_code, reference]
    );

    return res.status(200).json({
      success: true,
      message: 'Withdrawal initiated. Funds settle once the gateway confirms the transfer.',
      data: {
        reference,
        requested_amount: requestedAmount,
        gateway_fee: WITHDRAWAL_FEE_FLAT,
        net_payout: netPayout,
        gateway_status: transferResponse.data.data && transferResponse.data.data.status,
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Confirm Withdrawal Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

const refundFailedDebit = async (reference, amount, vaultId, userId, reason) => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE transactions SET status = 'failed', failure_reason = $2 WHERE gateway_reference = $1 AND status = 'pending'`,
      [reference, reason || null]
    );
    await client.query(
      `UPDATE vault_members SET contributed_amount = contributed_amount + $1
       WHERE vault_id = $2 AND user_id = $3`,
      [amount, vaultId, userId]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err }, 'Refund Failed Withdrawal Error');
  } finally {
    client.release();
  }
};

/**
 * Settle a deposit once Paystack confirms the charge outcome. Idempotent —
 * a transaction is only ever moved out of 'pending' once.
 */
const settleDeposit = async (reference, outcome, reason) => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const txResult = await client.query(
      `SELECT id, user_id, destination_vault_id, amount, status
       FROM transactions
       WHERE gateway_reference = $1 AND tx_type = 'momo_deposit'
       FOR UPDATE`,
      [reference]
    );

    if (txResult.rows.length === 0 || txResult.rows[0].status !== 'pending') {
      await client.query('ROLLBACK');
      return;
    }

    const tx = txResult.rows[0];
    const newStatus = outcome === 'success' ? 'success' : 'failed';
    await client.query(
      `UPDATE transactions SET status = $1, failure_reason = $2 WHERE id = $3`,
      [newStatus, outcome === 'failed' ? reason || null : null, tx.id]
    );

    if (outcome === 'success') {
      await client.query(
        `UPDATE vault_members SET contributed_amount = contributed_amount + $1
         WHERE vault_id = $2 AND user_id = $3`,
        [tx.amount, tx.destination_vault_id, tx.user_id]
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

/**
 * Settle a withdrawal or maturity payout once Paystack confirms the transfer outcome.
 * Both reserve (deduct) the balance at request time, so a failure must refund it — the
 * settlement shape is identical, only the originating flow differs.
 */
const settleDebit = async (reference, outcome, reason) => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const txResult = await client.query(
      `SELECT id, user_id, source_vault_id, amount, status
       FROM transactions
       WHERE gateway_reference = $1 AND tx_type IN ('momo_withdrawal', 'final_payout')
       FOR UPDATE`,
      [reference]
    );

    if (txResult.rows.length === 0 || txResult.rows[0].status !== 'pending') {
      await client.query('ROLLBACK');
      return;
    }

    const tx = txResult.rows[0];
    const newStatus = outcome === 'success' ? 'success' : 'failed';
    await client.query(
      `UPDATE transactions SET status = $1, failure_reason = $2 WHERE id = $3`,
      [newStatus, outcome === 'failed' ? reason || null : null, tx.id]
    );

    if (outcome === 'failed') {
      await client.query(
        `UPDATE vault_members SET contributed_amount = contributed_amount + $1
         WHERE vault_id = $2 AND user_id = $3`,
        [tx.amount, tx.source_vault_id, tx.user_id]
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

/**
 * Paystack webhook — settles deposits and withdrawals from gateway events.
 * POST /api/v1/webhooks/paystack
 */
const paystackWebhook = async (req, res) => {
  try {
    const signature = req.headers['x-paystack-signature'];
    const isValid = paystack.verifyWebhookSignature(req.rawBody, signature);

    if (!isValid) {
      return res.status(401).json({ success: false, message: 'Invalid webhook signature.' });
    }

    const event = req.body || {};
    const reference = event.data && event.data.reference;
    // Paystack uses different field names for the human-readable failure detail
    // depending on event type — check both.
    const reason = event.data && (event.data.gateway_response || event.data.message);

    if (reference) {
      if (event.event === 'charge.success') {
        await settleDeposit(reference, 'success');
      } else if (event.event === 'charge.failed') {
        await settleDeposit(reference, 'failed', reason);
      } else if (event.event === 'transfer.success') {
        await settleDebit(reference, 'success');
      } else if (event.event === 'transfer.failed' || event.event === 'transfer.reversed') {
        await settleDebit(reference, 'failed', reason);
      }
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    req.log.error({ err: error }, 'Paystack Webhook Error');
    // Non-200 so Paystack retries delivery once the underlying issue is fixed.
    return res.status(500).json({ received: false });
  }
};

/**
 * List the authenticated user's transaction history
 * GET /api/v1/transactions
 */
const listTransactions = async (req, res) => {
  try {
    const userId = req.user.id;
    const limit = clampInt(req.query.limit, { min: 1, max: 100, fallback: 50 });
    const offset = clampInt(req.query.offset, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });

    const result = await db.query(
      `SELECT id, source_vault_id, destination_vault_id, amount, gateway_fee, tx_type, status, gateway_reference, failure_reason, created_at
       FROM transactions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    );

    const countResult = await db.query(`SELECT COUNT(*) AS total FROM transactions WHERE user_id = $1`, [userId]);

    return res.status(200).json({
      success: true,
      data: result.rows,
      pagination: { total: Number(countResult.rows[0].total), limit, offset },
    });
  } catch (error) {
    req.log.error({ err: error }, 'List Transactions Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = { initializeDeposit, submitDepositOtp, requestWithdrawal, confirmWithdrawal, paystackWebhook, listTransactions, refundFailedDebit, settleDeposit };
