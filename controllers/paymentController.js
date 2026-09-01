const crypto = require('crypto');
const db = require('../config/db');
const paystack = require('../utils/paystack');
const { DEPOSIT_FEE_PERCENT, WITHDRAWAL_FEE_FLAT } = require('../config/fees');
const { isValidAmount, MAX_TRANSACTION_AMOUNT } = require('../utils/validators');

const round2 = (n) => Math.round(Number(n) * 100) / 100;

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

    const vaultResult = await db.query(
      `SELECT id FROM vaults WHERE created_by = $1 AND v_type = 'personal'`,
      [userId]
    );
    if (vaultResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Create a personal vault before depositing.' });
    }
    const vaultId = vaultResult.rows[0].id;

    const userResult = await db.query(
      `SELECT phone_number, momo_network FROM users WHERE id = $1`,
      [userId]
    );
    const user = userResult.rows[0];

    const gatewayFee = round2(requestedAmount * DEPOSIT_FEE_PERCENT);
    const totalCharge = round2(requestedAmount + gatewayFee);
    const reference = `DEP-${crypto.randomUUID()}`;
    // Paystack requires an email on every charge; registration only collects a phone number,
    // so a placeholder is synthesized here. Users never see or provide this address.
    const email = `${user.phone_number}@siesika.app`;

    const chargeResponse = await paystack.chargeMomo({
      email,
      amountCedis: totalCharge,
      phone: user.phone_number,
      momoNetwork: user.momo_network,
      reference,
    });

    if (!chargeResponse.ok) {
      return res.status(502).json({
        success: false,
        message: 'Failed to initialize MoMo deposit with the payment gateway.',
        gateway: chargeResponse.data,
      });
    }

    await db.query(
      `INSERT INTO transactions (user_id, destination_vault_id, amount, gateway_fee, tx_type, status, gateway_reference)
       VALUES ($1, $2, $3, $4, 'momo_deposit', 'pending', $5)`,
      [userId, vaultId, requestedAmount, gatewayFee, reference]
    );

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
    console.error('Initialize Deposit Error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Withdraw from the caller's Personal Susu vault to their registered MoMo wallet
 * POST /api/v1/vaults/personal/withdraw
 */
const withdraw = async (req, res) => {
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

    const userResult = await db.query(
      `SELECT full_name, phone_number, momo_network FROM users WHERE id = $1`,
      [userId]
    );
    const user = userResult.rows[0];

    const reference = `WD-${crypto.randomUUID()}`;
    let vaultId;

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

      await client.query(
        `INSERT INTO transactions (user_id, source_vault_id, amount, gateway_fee, tx_type, status, gateway_reference)
         VALUES ($1, $2, $3, $4, 'momo_withdrawal', 'pending', $5)`,
        [userId, vaultId, requestedAmount, WITHDRAWAL_FEE_FLAT, reference]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    // Balance is now reserved for this payout. From here, any gateway failure must refund it.
    const netPayout = round2(requestedAmount - WITHDRAWAL_FEE_FLAT);

    const recipientResponse = await paystack.createTransferRecipient({
      name: user.full_name,
      phone: user.phone_number,
      momoNetwork: user.momo_network,
    });

    if (!recipientResponse.ok) {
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
      await refundFailedDebit(reference, requestedAmount, vaultId, userId, transferResponse.data && transferResponse.data.message);
      return res.status(502).json({
        success: false,
        message: 'Failed to initiate MoMo payout with the payment gateway.',
        gateway: transferResponse.data,
      });
    }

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
    console.error('Withdraw Error:', error);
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
    console.error('Refund Failed Withdrawal Error:', err);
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
    console.error('Paystack Webhook Error:', error);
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
    const result = await db.query(
      `SELECT id, source_vault_id, destination_vault_id, amount, gateway_fee, tx_type, status, gateway_reference, failure_reason, created_at
       FROM transactions
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );
    return res.status(200).json({ success: true, data: result.rows });
  } catch (error) {
    console.error('List Transactions Error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = { initializeDeposit, withdraw, paystackWebhook, listTransactions, refundFailedDebit };
