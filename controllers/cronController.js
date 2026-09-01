const crypto = require('crypto');
const db = require('../config/db');
const paystack = require('../utils/paystack');
const { WITHDRAWAL_FEE_FLAT } = require('../config/fees');
const { refundFailedDebit } = require('./paymentController');
const logger = require('../utils/logger');

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// Reserves one beneficiary's full balance and records a pending payout transaction.
// Atomic per beneficiary so one failure doesn't block the rest of the batch.
const reservePayout = async (vaultId, userId, balance, reference) => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `UPDATE vault_members SET contributed_amount = contributed_amount - $1
       WHERE vault_id = $2 AND user_id = $3`,
      [balance, vaultId, userId]
    );

    await client.query(
      `INSERT INTO transactions (user_id, source_vault_id, amount, gateway_fee, tx_type, status, gateway_reference)
       VALUES ($1, $2, $3, $4, 'final_payout', 'pending', $5)`,
      [userId, vaultId, balance, WITHDRAWAL_FEE_FLAT, reference]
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

    const bulkResponse = await paystack.initiateBulkTransfer(bulkTransfers);

    if (!bulkResponse.ok) {
      req.log.error(
        { gatewayStatus: bulkResponse.status, gateway: bulkResponse.data },
        'Paystack Initiate Bulk Transfer Failed'
      );
      // The gateway rejected the whole batch — refund every reservation that made it this far.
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

    return res.status(200).json({
      success: true,
      message: 'Maturity payouts queued. Final status reconciles via the Paystack webhook.',
      data: {
        queued: queued.length,
        bulk_transferred: bulkTransfers.length,
        recipient_failures: recipientFailures,
        gateway_status: bulkResponse.data.data && bulkResponse.data.data.status,
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Process Vault Payouts Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = { processVaultPayouts };
