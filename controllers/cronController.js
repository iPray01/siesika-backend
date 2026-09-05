const crypto = require('crypto');
const db = require('../config/db');
const paystack = require('../utils/paystack');
const { WITHDRAWAL_FEE_FLAT } = require('../config/fees');
const { refundFailedDebit, settleDeposit } = require('./paymentController');
const { alertAdminsInsufficientBalance } = require('../utils/adminAlerts');
const logger = require('../utils/logger');

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// Live Paystack floating balance in cedis for the GHS currency, or null if the lookup
// itself failed — callers treat null the same as "can't cover it" (never disperse blind).
const getGhsBalanceCedis = async (log) => {
  const balanceResponse = await paystack.getBalance();
  if (!balanceResponse.ok) {
    log.error({ gatewayStatus: balanceResponse.status, gateway: balanceResponse.data }, 'Paystack Get Balance Failed');
    return null;
  }
  const ghsEntry = (balanceResponse.data.data || []).find((b) => b.currency === 'GHS');
  return ghsEntry ? paystack.toCedis(ghsEntry.balance) : null;
};

// Reserves one beneficiary's full balance and records a pending payout transaction.
// Atomic per beneficiary so one failure doesn't block the rest of the batch.
//
// Insert the transaction FIRST, before touching the balance — idx_one_final_payout_per_vault
// (db/init.sql) makes a second final_payout row for the same vault a unique-violation, so if
// two overlapping cron runs (a manual trigger landing mid-schedule, a retried request, etc.)
// both reach this function for the same vault, only the first actually debits anything; the
// second's INSERT fails, is rolled back, and nothing is deducted. The caller-side "beneficiary
// eligible for a payout" query has a TOCTOU gap between two concurrent runs (it only excludes
// vaults with an EXISTING final_payout row, read before either run's insert lands) — this DB
// constraint is what actually closes it, the same pattern idx_one_personal_vault_per_user uses
// for personal vaults.
const reservePayout = async (vaultId, userId, balance, reference) => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    try {
      await client.query(
        `INSERT INTO transactions (user_id, source_vault_id, amount, gateway_fee, tx_type, status, gateway_reference)
         VALUES ($1, $2, $3, $4, 'final_payout', 'pending', $5)`,
        [userId, vaultId, balance, WITHDRAWAL_FEE_FLAT, reference]
      );
    } catch (insertError) {
      if (insertError.code === '23505') {
        // Another concurrent run already queued this vault's payout — skip without debiting.
        await client.query('ROLLBACK');
        return false;
      }
      throw insertError;
    }

    await client.query(
      `UPDATE vault_members SET contributed_amount = contributed_amount - $1
       WHERE vault_id = $2 AND user_id = $3`,
      [balance, vaultId, userId]
    );

    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err }, 'Reserve Payout Error');
    return false;
  } finally {
    client.release();
  }
};

/**
 * Find vaults that have matured (maturity_date <= today) and have not already had a
 * payout processed, queue a GH₵1.00-fee payout for every eligible active member, and
 * trigger a Paystack bulk transfer. Settlement (success/failure) is reconciled later
 * by the same webhook that reconciles withdrawals — this endpoint only ever queues
 * 'pending' transactions, never marks a payout complete itself.
 * GET /api/v1/cron/vault-payouts
 */
const processVaultPayouts = async (req, res) => {
  try {
    // "Not already processed" guard: any existing final_payout transaction sourced from a
    // vault — pending, success, or failed — means that vault is skipped on future runs.
    // A failed payout needs manual/admin reconciliation, not automatic reprocessing.
    const beneficiariesResult = await db.query(
      `SELECT v.id AS vault_id, v.v_type, v.title, vm.user_id, vm.contributed_amount AS balance,
              u.full_name, u.phone_number, u.momo_network
       FROM vaults v
       JOIN vault_members vm ON vm.vault_id = v.id AND vm.status = 'active'
       JOIN users u ON u.id = vm.user_id
       WHERE v.maturity_date IS NOT NULL
         AND v.maturity_date <= CURRENT_DATE
         AND vm.contributed_amount > $1
         AND NOT EXISTS (
           SELECT 1 FROM transactions t WHERE t.source_vault_id = v.id AND t.tx_type = 'final_payout'
         )`,
      [WITHDRAWAL_FEE_FLAT]
    );

    if (beneficiariesResult.rows.length === 0) {
      return res.status(200).json({ success: true, message: 'No maturing vaults with eligible balances.', data: { queued: 0 } });
    }

    // Phase 1: reserve every eligible beneficiary's balance and record a pending transaction.
    const queued = [];
    for (const b of beneficiariesResult.rows) {
      const balance = round2(b.balance);
      const reference = `PAYOUT-${crypto.randomUUID()}`;
      const reserved = await reservePayout(b.vault_id, b.user_id, balance, reference);
      if (reserved) {
        queued.push({ ...b, balance, reference });
      }
    }

    // Phase 2: create a Paystack transfer recipient per beneficiary. A beneficiary whose
    // recipient creation fails is refunded immediately and excluded from the bulk call —
    // it does not block payouts for everyone else.
    const bulkTransfers = [];
    const recipientFailures = [];
    for (const q of queued) {
      const recipientResponse = await paystack.createTransferRecipient({
        name: q.full_name,
        phone: q.phone_number,
        momoNetwork: q.momo_network,
      });

      if (!recipientResponse.ok) {
        req.log.error(
          { userId: q.user_id, gatewayStatus: recipientResponse.status, gateway: recipientResponse.data },
          'Paystack Create Transfer Recipient Failed (cron payout)'
        );
        await refundFailedDebit(q.reference, q.balance, q.vault_id, q.user_id, recipientResponse.data && recipientResponse.data.message);
        recipientFailures.push({ user_id: q.user_id, vault_id: q.vault_id, gateway: recipientResponse.data });
        continue;
      }

      bulkTransfers.push({
        amountCedis: round2(q.balance - WITHDRAWAL_FEE_FLAT),
        recipientCode: recipientResponse.data.data.recipient_code,
        reference: q.reference,
        reason: `SieSika maturity payout — ${q.title}`,
      });
    }

    if (bulkTransfers.length === 0) {
      return res.status(502).json({
        success: false,
        message: 'No payouts could be queued — every recipient registration failed.',
        data: { queued: queued.length, recipient_failures: recipientFailures },
      });
    }

    // Proactive check — every maturity payout stays fully automatic (no admin approval, unlike
    // personal vault withdrawals), but there's no point firing a bulk transfer we already know
    // Paystack's float can't cover. Skips straight to the same "queued, will retry" outcome the
    // reactive branch below already produces, and alerts admins with the exact top-up amount
    // instead of leaving the shortfall to surface only when someone happens to check.
    const batchTotalCedis = round2(bulkTransfers.reduce((sum, t) => sum + t.amountCedis, 0));
    const availableCedis = await getGhsBalanceCedis(req.log);

    if (availableCedis === null || availableCedis < batchTotalCedis) {
      await alertAdminsInsufficientBalance(req.log, {
        neededCedis: batchTotalCedis,
        availableCedis,
        subject: `a batch of ${bulkTransfers.length} maturity payout(s)`,
      });
      return res.status(200).json({
        success: true,
        message: 'Maturity payouts queued but the Paystack balance can’t cover this batch — admins have been alerted to top up. Everything stays reserved and pays out automatically once funded.',
        data: {
          queued: queued.length,
          bulk_queued_pending_retry: bulkTransfers.length,
          needed: batchTotalCedis,
          available_balance: availableCedis,
          recipient_failures: recipientFailures,
        },
      });
    }

    const bulkResponse = await paystack.initiateBulkTransfer(bulkTransfers);

    if (!bulkResponse.ok) {
      req.log.error(
        { gatewayStatus: bulkResponse.status, gateway: bulkResponse.data },
        'Paystack Initiate Bulk Transfer Failed'
      );

      // Insufficient Paystack Balance is a temporary liquidity problem, not a permanently
      // invalid batch — refunding would undo payouts the platform still owes. Leave every
      // reservation as-is (pending, gateway_transfer_code still NULL); the payout-retry cron
      // targets exactly that set once the balance recovers. The proactive check above passed
      // moments ago, so this means a race — something else drew down the float in between.
      if (paystack.isInsufficientBalance(bulkResponse.data)) {
        await alertAdminsInsufficientBalance(req.log, {
          neededCedis: batchTotalCedis,
          availableCedis,
          subject: `a batch of ${bulkTransfers.length} maturity payout(s)`,
        });
        return res.status(200).json({
          success: true,
          message: 'Maturity payouts queued but temporarily unavailable at the gateway — admins have been alerted to top up; will pay out automatically once available.',
          data: { queued: queued.length, bulk_queued_pending_retry: bulkTransfers.length, recipient_failures: recipientFailures },
        });
      }

      // Any other rejection is treated as permanent — refund every reservation that made it this far.
      for (const t of bulkTransfers) {
        const q = queued.find((item) => item.reference === t.reference);
        await refundFailedDebit(t.reference, q.balance, q.vault_id, q.user_id, bulkResponse.data && bulkResponse.data.message);
      }
      return res.status(502).json({
        success: false,
        message: 'Failed to initiate bulk payout with the payment gateway.',
        gateway: bulkResponse.data,
      });
    }

    // Record each accepted transfer's code — this is what tells the payout-retry cron a
    // transfer is genuinely in flight at Paystack and must not be retried.
    for (const item of bulkResponse.data.data || []) {
      await db.query(
        `UPDATE transactions SET gateway_transfer_code = $1 WHERE gateway_reference = $2`,
        [item.transfer_code, item.reference]
      );
    }

    return res.status(200).json({
      success: true,
      message: 'Maturity payouts queued. Final status reconciles via the Paystack webhook.',
      data: {
        queued: queued.length,
        bulk_transferred: bulkTransfers.length,
        recipient_failures: recipientFailures,
        // /transfer/bulk's data is an array (one entry per transfer), unlike the single
        // /transfer endpoint's object — bug found while adding the retry cron above.
        gateway_statuses: (bulkResponse.data.data || []).map((item) => ({ reference: item.reference, status: item.status })),
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Process Vault Payouts Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

// A deposit becomes 'pending' the instant initializeDeposit fires the Paystack charge, and
// is only ever moved out of that state by the Paystack webhook (see settleDeposit in
// paymentController.js). If that webhook is never delivered — a wrong/misconfigured Webhook
// URL in the Paystack dashboard, a dropped delivery, anything outside this codebase's own
// control — the deposit sits 'pending' forever even though Paystack itself resolved it one
// way or the other (confirmed live 2026-09-01, see the README's "Known Gaps" entry this
// closes). This asks Paystack directly — the same live lookup admin's failed-transactions
// view already does via verifyChargeStatus — and settles through the exact same
// settleDeposit() the webhook itself uses, so it's equally idempotent and carries no
// double-credit risk if the webhook shows up later anyway (settleDeposit only ever acts on
// a transaction still 'pending').
//
// Only deposits older than 10 minutes are checked — comfortably longer than a webhook ever
// legitimately takes to arrive, so this never races a delivery that's simply in flight.
const reconcileStaleDeposits = async (req) => {
  const staleResult = await db.query(
    `SELECT gateway_reference FROM transactions
     WHERE tx_type = 'momo_deposit' AND status = 'pending'
       AND gateway_reference IS NOT NULL
       AND created_at < NOW() - INTERVAL '10 minutes'`
  );

  let settledSuccess = 0;
  let settledFailed = 0;
  let stillPending = 0;

  // Paystack's charge-verify status values that mean the charge is genuinely finished, one
  // way or the other — anything else ('pending', 'ongoing', 'send_otp', ...) means the
  // customer may still be completing the MoMo prompt, so it's left for the next run.
  const RESOLVED_FAILED_CHARGE_STATUSES = ['failed', 'abandoned', 'reversed'];

  for (const { gateway_reference: reference } of staleResult.rows) {
    try {
      const verifyResponse = await paystack.verifyChargeStatus(reference);
      const gatewayStatus = verifyResponse.ok && verifyResponse.data.data ? verifyResponse.data.data.status : null;

      if (gatewayStatus === 'success') {
        await settleDeposit(reference, 'success');
        settledSuccess += 1;
      } else if (RESOLVED_FAILED_CHARGE_STATUSES.includes(gatewayStatus)) {
        await settleDeposit(reference, 'failed', verifyResponse.data.data.gateway_response || gatewayStatus);
        settledFailed += 1;
      } else {
        stillPending += 1;
      }
    } catch (err) {
      req.log.error({ err, reference }, 'Reconcile Stale Deposit Error');
      stillPending += 1;
    }
  }

  return { checked: staleResult.rows.length, settled_success: settledSuccess, settled_failed: settledFailed, still_pending: stillPending };
};

/**
 * Retry momo_withdrawal/final_payout transactions Paystack rejected outright for
 * insufficient_balance — status='pending' with gateway_transfer_code IS NULL means nothing
 * was ever accepted at Paystack, so retrying with the same gateway_reference is safe: no
 * duplicate-payout risk, since Paystack never created a transfer for it the first time.
 * A transaction is left untouched (retried again next run) if it's still insufficient_balance,
 * refunded if it now fails for a different, permanent reason, and has its
 * gateway_transfer_code recorded (still pending, awaiting the usual webhook) if it succeeds.
 *
 * Also reconciles stale pending deposits against Paystack directly (see
 * reconcileStaleDeposits above) — folded into this same daily cron rather than a separate
 * endpoint, since Vercel's Hobby plan caps this project at 2 cron jobs and both slots are
 * already spoken for (vault-payouts, this one).
 * GET /api/v1/cron/retry-payouts
 */
const retryPendingPayouts = async (req, res) => {
  try {
    const depositsReconciled = await reconcileStaleDeposits(req);

    const pendingResult = await db.query(
      `SELECT t.id, t.user_id, t.source_vault_id, t.amount, t.gateway_fee, t.gateway_reference,
              u.full_name, u.phone_number, u.momo_network
       FROM transactions t
       JOIN users u ON u.id = t.user_id
       WHERE t.tx_type IN ('momo_withdrawal', 'final_payout')
         AND t.status = 'pending'
         AND t.gateway_transfer_code IS NULL`
    );

    if (pendingResult.rows.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No payouts awaiting retry.',
        data: { retried: 0, deposits_reconciled: depositsReconciled },
      });
    }

    let succeeded = 0;
    let stillInsufficientBalance = 0;
    let stillInsufficientTotalCedis = 0;
    let refunded = 0;

    for (const tx of pendingResult.rows) {
      const recipientResponse = await paystack.createTransferRecipient({
        name: tx.full_name,
        phone: tx.phone_number,
        momoNetwork: tx.momo_network,
      });

      if (!recipientResponse.ok) {
        req.log.error(
          { userId: tx.user_id, gatewayStatus: recipientResponse.status, gateway: recipientResponse.data },
          'Paystack Create Transfer Recipient Failed (payout retry)'
        );
        await refundFailedDebit(tx.gateway_reference, tx.amount, tx.source_vault_id, tx.user_id, recipientResponse.data && recipientResponse.data.message);
        refunded += 1;
        continue;
      }

      const netPayout = round2(Number(tx.amount) - Number(tx.gateway_fee));
      const transferResponse = await paystack.initiateTransfer({
        amountCedis: netPayout,
        recipientCode: recipientResponse.data.data.recipient_code,
        reference: tx.gateway_reference,
        reason: 'SieSika payout retry',
      });

      if (!transferResponse.ok) {
        if (paystack.isInsufficientBalance(transferResponse.data)) {
          stillInsufficientBalance += 1;
          stillInsufficientTotalCedis = round2(stillInsufficientTotalCedis + netPayout);
          continue;
        }
        req.log.error(
          { userId: tx.user_id, gatewayStatus: transferResponse.status, gateway: transferResponse.data },
          'Paystack Retry Transfer Failed'
        );
        await refundFailedDebit(tx.gateway_reference, tx.amount, tx.source_vault_id, tx.user_id, transferResponse.data && transferResponse.data.message);
        refunded += 1;
        continue;
      }

      await db.query(
        `UPDATE transactions SET gateway_transfer_code = $1 WHERE id = $2`,
        [transferResponse.data.data && transferResponse.data.data.transfer_code, tx.id]
      );
      succeeded += 1;
    }

    // One alert for the whole pass, not one per transaction — a shortfall usually blocks
    // several queued payouts at once, and nobody needs a dozen identical texts for it.
    if (stillInsufficientBalance > 0) {
      const availableCedis = await getGhsBalanceCedis(req.log);
      await alertAdminsInsufficientBalance(req.log, {
        neededCedis: stillInsufficientTotalCedis,
        availableCedis,
        subject: `${stillInsufficientBalance} queued payout(s) still awaiting retry`,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Payout retry pass complete.',
      data: {
        retried: pendingResult.rows.length,
        succeeded,
        still_insufficient_balance: stillInsufficientBalance,
        refunded,
        deposits_reconciled: depositsReconciled,
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Retry Pending Payouts Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = { processVaultPayouts, retryPendingPayouts };
