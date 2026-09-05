const db = require('../config/db');
const paystack = require('../utils/paystack');
const logger = require('../utils/logger');
const { clampInt, isValidUuid } = require('../utils/validators');
const { refundFailedDebit } = require('./paymentController');
const { alertAdminsInsufficientBalance } = require('../utils/adminAlerts');

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/**
 * List users pending admin approval — a decision (approved or rejected) removes a user
 * from this listing either way, so it only ever shows accounts still awaiting one. Also
 * excludes accounts that haven't verified their phone yet: reviewing an unverified signup
 * for approval is premature (they may never come back to finish verifying, or the details
 * submitted haven't even been proven to belong to them), and login is blocked until
 * phone_verified anyway, so there's nothing for an admin to usefully act on yet.
 * GET /api/v1/admin/users/pending
 */
const listPendingUsers = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, created_at
       FROM users
       WHERE is_approved = FALSE AND is_rejected = FALSE AND phone_verified = TRUE
       ORDER BY created_at ASC`
    );

    return res.status(200).json({ success: true, data: result.rows });
  } catch (error) {
    req.log.error({ err: error }, 'List Pending Users Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Approve a registered user so they can start transacting. Also clears is_rejected, in case
 * a previously rejected account is being approved after a change of mind — approve/reject
 * are meant to be mutually exclusive, reversible states.
 * PATCH /api/v1/admin/users/:id/approve
 */
const approveUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const result = await db.query(
      `UPDATE users
       SET is_approved = TRUE, is_rejected = FALSE, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, updated_at`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'User approved. They can now transact on the platform.',
      data: result.rows[0],
    });
  } catch (error) {
    req.log.error({ err: error }, 'Approve User Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Reject a registered user's account. Mirrors approveUser exactly — flips the opposite
 * flag, also mutually exclusive with is_approved. Unlike suspend, this doesn't block login
 * (login was never gated by is_approved either) — it's a signup-review decision, not an
 * account-in-good-standing freeze; a rejected user can still log in and see their status.
 * PATCH /api/v1/admin/users/:id/reject
 */
const rejectUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const result = await db.query(
      `UPDATE users
       SET is_approved = FALSE, is_rejected = TRUE, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, updated_at`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'User rejected.',
      data: result.rows[0],
    });
  } catch (error) {
    req.log.error({ err: error }, 'Reject User Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Global platform metrics
 * GET /api/v1/admin/platform-metrics
 */
const getPlatformMetrics = async (req, res) => {
  try {
    const [vaultCounts, liquidity, userCounts, processedVolume] = await Promise.all([
      db.query(`SELECT v_type, COUNT(*) AS count FROM vaults GROUP BY v_type`),
      db.query(`SELECT COALESCE(SUM(contributed_amount), 0) AS total FROM vault_members WHERE status = 'active'`),
      db.query(
        `SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE is_approved) AS approved,
                COUNT(*) FILTER (WHERE is_suspended) AS suspended
         FROM users`
      ),
      db.query(
        `SELECT tx_type, COALESCE(SUM(amount), 0) AS volume, COALESCE(SUM(gateway_fee), 0) AS fees
         FROM transactions WHERE status = 'success' GROUP BY tx_type`
      ),
    ]);

    const activeVaults = vaultCounts.rows.reduce((acc, row) => {
      acc[row.v_type] = Number(row.count);
      return acc;
    }, { personal: 0, group: 0 });

    // Cumulative, all-time totals across every successful transaction — NOT a balance.
    // Unlike total_system_liquidity (a point-in-time snapshot of what's currently in vaults),
    // this only ever grows: a withdrawal decreases liquidity but still adds its amount here,
    // and an internal transfer (net-zero to liquidity) still counts as volume moved. Split by
    // tx_type so "why does volume exceed liquidity" is answerable from the response itself
    // instead of requiring a raw SQL query — found as a real point of confusion reading the
    // admin dashboard once transactions of every type had actually occurred.
    const volumeByType = { momo_deposit: 0, momo_withdrawal: 0, internal_transfer: 0, final_payout: 0 };
    const feesByType = { momo_deposit: 0, momo_withdrawal: 0, internal_transfer: 0, final_payout: 0 };
    let totalVolume = 0;
    let totalFees = 0;
    for (const row of processedVolume.rows) {
      volumeByType[row.tx_type] = Number(row.volume);
      feesByType[row.tx_type] = Number(row.fees);
      totalVolume += Number(row.volume);
      totalFees += Number(row.fees);
    }

    return res.status(200).json({
      success: true,
      data: {
        active_vaults: { ...activeVaults, total: activeVaults.personal + activeVaults.group },
        total_system_liquidity: liquidity.rows[0].total,
        users: {
          total: Number(userCounts.rows[0].total),
          approved: Number(userCounts.rows[0].approved),
          suspended: Number(userCounts.rows[0].suspended),
        },
        processed_transaction_volume: { total: totalVolume, by_type: volumeByType },
        fees_collected: { total: totalFees, by_type: feesByType },
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Get Platform Metrics Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Search/list users with status filters
 * GET /api/v1/admin/users
 */
const listUsers = async (req, res) => {
  try {
    const { q, is_suspended, is_approved, is_rejected, sys_role } = req.query;
    const limit = clampInt(req.query.limit, { min: 1, max: 200, fallback: 50 });
    const offset = clampInt(req.query.offset, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });

    const conditions = [];
    const params = [];

    if (q) {
      params.push(`%${q}%`);
      conditions.push(`(full_name ILIKE $${params.length} OR phone_number ILIKE $${params.length})`);
    }
    if (is_suspended === 'true' || is_suspended === 'false') {
      params.push(is_suspended === 'true');
      conditions.push(`is_suspended = $${params.length}`);
    }
    if (is_approved === 'true' || is_approved === 'false') {
      params.push(is_approved === 'true');
      conditions.push(`is_approved = $${params.length}`);
    }
    if (is_rejected === 'true' || is_rejected === 'false') {
      params.push(is_rejected === 'true');
      conditions.push(`is_rejected = $${params.length}`);
    }
    if (sys_role && ['user', 'super_admin', 'support_staff'].includes(sys_role)) {
      params.push(sys_role);
      conditions.push(`sys_role = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    params.push(limit);
    params.push(offset);

    const result = await db.query(
      `SELECT id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, created_at
       FROM users
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const countResult = await db.query(`SELECT COUNT(*) AS total FROM users ${whereClause}`, params.slice(0, params.length - 2));

    return res.status(200).json({
      success: true,
      data: result.rows,
      pagination: { total: Number(countResult.rows[0].total), limit, offset },
    });
  } catch (error) {
    req.log.error({ err: error }, 'List Users Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Freeze/unfreeze a user account. Suspension is enforced everywhere by verifyToken
 * (middleware/auth.js), which already blocks a suspended user from every authenticated
 * route — including all deposits, withdrawals, and transfers — before it reaches any
 * route handler. This endpoint only flips the flag.
 * PATCH /api/v1/admin/users/:id/suspend
 */
const suspendUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { is_suspended } = req.body;

    if (!isValidUuid(id)) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }
    if (typeof is_suspended !== 'boolean') {
      return res.status(400).json({ success: false, message: 'is_suspended must be a boolean.' });
    }
    if (id === req.user.id) {
      return res.status(400).json({ success: false, message: 'You cannot suspend your own account.' });
    }

    const result = await db.query(
      `UPDATE users
       SET is_suspended = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING id, full_name, phone_number, sys_role, is_suspended, is_approved, updated_at`,
      [is_suspended, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    return res.status(200).json({
      success: true,
      message: is_suspended ? 'Account suspended.' : 'Account unsuspended.',
      data: result.rows[0],
    });
  } catch (error) {
    req.log.error({ err: error }, 'Suspend User Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

// Best-effort live lookup — a gateway hiccup here must never break the reconciliation
// listing itself, so failures are swallowed into a null gateway_status.
const fetchLiveGatewayStatus = async (tx) => {
  try {
    if (tx.tx_type === 'momo_deposit') {
      const result = await paystack.verifyChargeStatus(tx.gateway_reference);
      return result.ok && result.data.data ? result.data.data.status : null;
    }
    if (tx.tx_type === 'momo_withdrawal' || tx.tx_type === 'final_payout') {
      const result = await paystack.verifyTransferStatus(tx.gateway_reference);
      return result.ok && result.data.data ? result.data.data.status : null;
    }
    return null; // internal_transfer never touches the gateway
  } catch (error) {
    logger.error({ err: error }, 'Fetch Live Gateway Status Error');
    return null;
  }
};

/**
 * Full transaction history across every user, for audit — unlike listFailedTransactions
 * this includes 'success' rows too and never does a live Paystack lookup (that's specifically
 * a reconciliation aid for pending/failed rows; doing it here as well would mean an unbounded
 * number of gateway calls against a long, mostly-settled history for no diagnostic benefit).
 * GET /api/v1/admin/transactions
 */
const listAllTransactions = async (req, res) => {
  try {
    const { q, status, tx_type } = req.query;
    const limit = clampInt(req.query.limit, { min: 1, max: 100, fallback: 50 });
    const offset = clampInt(req.query.offset, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });

    const conditions = [];
    const params = [];

    if (q) {
      params.push(`%${q}%`);
      conditions.push(`(u.full_name ILIKE $${params.length} OR u.phone_number ILIKE $${params.length})`);
    }
    if (status && ['pending', 'success', 'failed', 'awaiting_admin_approval'].includes(status)) {
      params.push(status);
      conditions.push(`t.status = $${params.length}`);
    }
    if (tx_type && ['momo_deposit', 'momo_withdrawal', 'internal_transfer', 'final_payout'].includes(tx_type)) {
      params.push(tx_type);
      conditions.push(`t.tx_type = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    params.push(limit);
    params.push(offset);

    const result = await db.query(
      `SELECT t.id, t.user_id, u.full_name, u.phone_number,
              t.source_vault_id, t.destination_vault_id, t.amount, t.gateway_fee,
              t.tx_type, t.status, t.gateway_reference, t.failure_reason, t.created_at
       FROM transactions t
       JOIN users u ON u.id = t.user_id
       ${whereClause}
       ORDER BY t.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const countResult = await db.query(
      `SELECT COUNT(*) AS total FROM transactions t JOIN users u ON u.id = t.user_id ${whereClause}`,
      params.slice(0, params.length - 2)
    );

    return res.status(200).json({
      success: true,
      data: result.rows,
      pagination: { total: Number(countResult.rows[0].total), limit, offset },
    });
  } catch (error) {
    req.log.error({ err: error }, 'List All Transactions Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Failed/unconfirmed transactions for audit and reconciliation. Enriches each row (current
 * page only) with a live Paystack lookup, independent of whether our webhook ever arrived —
 * this is the "gateway/webhook timeout diagnostics" deliverable.
 * GET /api/v1/admin/transactions/failed
 */
const listFailedTransactions = async (req, res) => {
  try {
    const limit = clampInt(req.query.limit, { min: 1, max: 50, fallback: 20 });
    const offset = clampInt(req.query.offset, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });

    const result = await db.query(
      `SELECT t.id, t.user_id, u.full_name, u.phone_number,
              t.source_vault_id, t.destination_vault_id, t.amount, t.gateway_fee,
              t.tx_type, t.status AS ledger_status, t.gateway_reference, t.failure_reason, t.created_at
       FROM transactions t
       JOIN users u ON u.id = t.user_id
       WHERE t.status IN ('pending', 'failed')
       ORDER BY t.created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const enriched = await Promise.all(
      result.rows.map(async (tx) => ({
        ...tx,
        gateway_status: tx.gateway_reference ? await fetchLiveGatewayStatus(tx) : null,
      }))
    );

    const countResult = await db.query(`SELECT COUNT(*) AS total FROM transactions WHERE status IN ('pending', 'failed')`);

    return res.status(200).json({
      success: true,
      data: enriched,
      pagination: { total: Number(countResult.rows[0].total), limit, offset },
    });
  } catch (error) {
    req.log.error({ err: error }, 'List Failed Transactions Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * List personal vault withdrawals awaiting admin review — every OTP-confirmed withdrawal
 * lands here first; nothing reaches Paystack until one of the two endpoints below acts on it.
 * GET /api/v1/admin/withdrawals/pending
 */
const listPendingWithdrawals = async (req, res) => {
  try {
    const limit = clampInt(req.query.limit, { min: 1, max: 100, fallback: 50 });
    const offset = clampInt(req.query.offset, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });

    const result = await db.query(
      `SELECT t.id, t.user_id, u.full_name, u.phone_number, u.momo_network,
              t.amount, t.gateway_fee, t.gateway_reference, t.created_at
       FROM transactions t
       JOIN users u ON u.id = t.user_id
       WHERE t.tx_type = 'momo_withdrawal' AND t.status = 'awaiting_admin_approval'
       ORDER BY t.created_at ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const countResult = await db.query(
      `SELECT COUNT(*) AS total FROM transactions WHERE tx_type = 'momo_withdrawal' AND status = 'awaiting_admin_approval'`
    );

    return res.status(200).json({
      success: true,
      data: result.rows,
      pagination: { total: Number(countResult.rows[0].total), limit, offset },
    });
  } catch (error) {
    req.log.error({ err: error }, 'List Pending Withdrawals Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Approve a personal vault withdrawal. Checks the live Paystack floating balance FIRST — if
 * it can't cover the payout, nothing is touched (the request stays awaiting_admin_approval so
 * this can simply be retried once funded) and every super_admin is alerted to top up. If it
 * can, the transaction is atomically flipped to 'pending' (guards against a double-approve
 * race — a second call finds 0 rows and 409s) and the Paystack transfer fires immediately,
 * reusing the exact reserve/refund/insufficient-balance handling the old direct-withdrawal
 * flow used, since 'pending' + gateway_transfer_code is exactly what settleDebit and the
 * payout-retry cron already expect.
 * PATCH /api/v1/admin/withdrawals/:id/approve
 */
const approveWithdrawal = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(404).json({ success: false, message: 'Withdrawal request not found.' });
    }

    const txResult = await db.query(
      `SELECT t.id, t.user_id, t.source_vault_id, t.amount, t.gateway_fee, t.gateway_reference, t.status,
              u.full_name, u.phone_number, u.momo_network
       FROM transactions t
       JOIN users u ON u.id = t.user_id
       WHERE t.id = $1 AND t.tx_type = 'momo_withdrawal'`,
      [id]
    );
    if (txResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Withdrawal request not found.' });
    }
    const tx = txResult.rows[0];
    if (tx.status !== 'awaiting_admin_approval') {
      return res.status(400).json({ success: false, message: `This withdrawal is already ${tx.status} — nothing to approve.` });
    }

    const netPayout = round2(Number(tx.amount) - Number(tx.gateway_fee));

    const balanceResponse = await paystack.getBalance();
    const ghsEntry = balanceResponse.ok
      ? (balanceResponse.data.data || []).find((b) => b.currency === 'GHS')
      : null;
    const availableCedis = ghsEntry ? paystack.toCedis(ghsEntry.balance) : null;

    if (availableCedis === null || availableCedis < netPayout) {
      if (!balanceResponse.ok) {
        req.log.error({ gatewayStatus: balanceResponse.status, gateway: balanceResponse.data }, 'Paystack Get Balance Failed');
      }
      await alertAdminsInsufficientBalance(req.log, { neededCedis: netPayout, availableCedis, subject: `withdrawal ${tx.gateway_reference}` });
      return res.status(200).json({
        success: true,
        approved: false,
        message: 'Paystack balance is insufficient to pay this out right now. Every admin has been alerted to top up — approve again once funded.',
        data: { reference: tx.gateway_reference, needed: netPayout, available_balance: availableCedis },
      });
    }

    // Atomic guard: only proceeds if this row is still awaiting approval, so two admins
    // approving the same request at once can't both fire a transfer.
    const claimResult = await db.query(
      `UPDATE transactions SET status = 'pending' WHERE id = $1 AND status = 'awaiting_admin_approval' RETURNING id`,
      [tx.id]
    );
    if (claimResult.rows.length === 0) {
      return res.status(409).json({ success: false, message: 'This withdrawal was already approved or rejected by another admin action.' });
    }

    const recipientResponse = await paystack.createTransferRecipient({
      name: tx.full_name,
      phone: tx.phone_number,
      momoNetwork: tx.momo_network,
    });

    if (!recipientResponse.ok) {
      req.log.error(
        { gatewayStatus: recipientResponse.status, gateway: recipientResponse.data },
        'Paystack Create Transfer Recipient Failed (withdrawal approval)'
      );
      await refundFailedDebit(tx.gateway_reference, tx.amount, tx.source_vault_id, tx.user_id, recipientResponse.data && recipientResponse.data.message);
      return res.status(502).json({
        success: false,
        message: 'Failed to register payout recipient with the payment gateway.',
        gateway: recipientResponse.data,
      });
    }

    const transferResponse = await paystack.initiateTransfer({
      amountCedis: netPayout,
      recipientCode: recipientResponse.data.data.recipient_code,
      reference: tx.gateway_reference,
      reason: 'SieSika Susu Withdrawal',
    });

    if (!transferResponse.ok) {
      req.log.error(
        { gatewayStatus: transferResponse.status, gateway: transferResponse.data },
        'Paystack Initiate Transfer Failed (withdrawal approval)'
      );

      // Balance check above passed but a concurrent transfer consumed it before this one
      // landed — leave it reserved and 'pending' (gateway_transfer_code still NULL) so the
      // existing payout-retry cron picks it up once the balance recovers, exactly like every
      // other insufficient-balance case in this codebase.
      if (paystack.isInsufficientBalance(transferResponse.data)) {
        await alertAdminsInsufficientBalance(req.log, { neededCedis: netPayout, availableCedis, subject: `withdrawal ${tx.gateway_reference}` });
        return res.status(200).json({
          success: true,
          approved: false,
          message: 'Approved, but the gateway balance ran out before the transfer landed — queued for automatic retry, and admins have been alerted to top up.',
          data: { reference: tx.gateway_reference, queued: true },
        });
      }

      await refundFailedDebit(tx.gateway_reference, tx.amount, tx.source_vault_id, tx.user_id, transferResponse.data && transferResponse.data.message);
      return res.status(502).json({
        success: false,
        message: 'Failed to initiate MoMo payout with the payment gateway.',
        gateway: transferResponse.data,
      });
    }

    await db.query(
      `UPDATE transactions SET gateway_transfer_code = $1 WHERE gateway_reference = $2`,
      [transferResponse.data.data && transferResponse.data.data.transfer_code, tx.gateway_reference]
    );

    return res.status(200).json({
      success: true,
      approved: true,
      message: 'Withdrawal approved. Payout initiated instantly — funds settle once the gateway confirms the transfer.',
      data: { reference: tx.gateway_reference, net_payout: netPayout },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Approve Withdrawal Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Reject a personal vault withdrawal still awaiting approval — refunds the reserved balance
 * back to the member's vault and marks the transaction failed. Mirrors rejectUser's shape.
 *
 * The status transition and the balance credit both happen inside one atomic claim
 * (`UPDATE ... WHERE status = 'awaiting_admin_approval'`), deliberately NOT via the shared
 * refundFailedDebit (which also matches 'pending', on purpose, for approveWithdrawal's own
 * post-claim failure paths). Without this exact guard, a reject racing a concurrent approve
 * on the same request could read a stale 'awaiting_admin_approval' status, credit the vault,
 * while the approve had already flipped it to 'pending' and was mid-flight on a REAL Paystack
 * transfer — crediting the vault a second time for money that was also genuinely paid out.
 * Found live: reported as a refund landing on top of a balance that was never actually
 * deducted, i.e. exactly this double-credit.
 * PATCH /api/v1/admin/withdrawals/:id/reject
 */
const rejectWithdrawal = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    if (!isValidUuid(id)) {
      return res.status(404).json({ success: false, message: 'Withdrawal request not found.' });
    }

    const existsResult = await db.query(
      `SELECT status FROM transactions WHERE id = $1 AND tx_type = 'momo_withdrawal'`,
      [id]
    );
    if (existsResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Withdrawal request not found.' });
    }

    const client = await db.pool.connect();
    let claimed;
    try {
      await client.query('BEGIN');

      const claimResult = await client.query(
        `UPDATE transactions SET status = 'failed', failure_reason = $2
         WHERE id = $1 AND status = 'awaiting_admin_approval'
         RETURNING user_id, source_vault_id, amount, gateway_reference`,
        [id, reason || 'Rejected by admin']
      );

      if (claimResult.rows.length === 0) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(400).json({
          success: false,
          message: `This withdrawal is already ${existsResult.rows[0].status} — nothing to reject.`,
        });
      }

      claimed = claimResult.rows[0];

      await client.query(
        `UPDATE vault_members SET contributed_amount = contributed_amount + $1 WHERE vault_id = $2 AND user_id = $3`,
        [claimed.amount, claimed.source_vault_id, claimed.user_id]
      );

      await client.query('COMMIT');
      client.release();
    } catch (err) {
      await client.query('ROLLBACK');
      client.release();
      throw err;
    }

    return res.status(200).json({
      success: true,
      message: 'Withdrawal rejected. The reserved amount was returned to the member’s vault.',
      data: { reference: claimed.gateway_reference },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Reject Withdrawal Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = {
  listPendingUsers,
  approveUser,
  rejectUser,
  getPlatformMetrics,
  listUsers,
  suspendUser,
  listAllTransactions,
  listFailedTransactions,
  listPendingWithdrawals,
  approveWithdrawal,
  rejectWithdrawal,
};
