const db = require('../config/db');
const paystack = require('../utils/paystack');
const logger = require('../utils/logger');
const { clampInt, isValidUuid } = require('../utils/validators');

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
    if (status && ['pending', 'success', 'failed'].includes(status)) {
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

module.exports = {
  listPendingUsers,
  approveUser,
  rejectUser,
  getPlatformMetrics,
  listUsers,
  suspendUser,
  listAllTransactions,
  listFailedTransactions,
};
