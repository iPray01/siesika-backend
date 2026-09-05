const db = require('../config/db');
const { isValidTitle, isFutureDate, isValidAmount, isValidUuid, MAX_TRANSACTION_AMOUNT } = require('../utils/validators');

const ALLOWED_STATUS_TRANSITIONS = ['active', 'rejected'];

/**
 * Create a goal-based syndicate group
 * POST /api/v1/vaults/group
 */
const createGroup = async (req, res) => {
  try {
    const userId = req.user.id;
    const { title, maturity_date, target_amount } = req.body;

    if (!title || !maturity_date) {
      return res.status(400).json({ success: false, message: 'title and maturity_date are required.' });
    }
    if (!isValidTitle(title)) {
      return res.status(400).json({ success: false, message: 'title must be a non-empty string of at most 120 characters.' });
    }
    if (!isFutureDate(maturity_date)) {
      return res.status(400).json({ success: false, message: 'maturity_date must be a valid future date.' });
    }
    if (
      target_amount !== undefined &&
      (!Number.isFinite(Number(target_amount)) || Number(target_amount) < 0 || Number(target_amount) > MAX_TRANSACTION_AMOUNT)
    ) {
      return res.status(400).json({ success: false, message: `target_amount must be between 0 and ${MAX_TRANSACTION_AMOUNT}.` });
    }

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const vaultResult = await client.query(
        `INSERT INTO vaults (title, v_type, maturity_date, created_by)
         VALUES ($1, 'group', $2, $3)
         RETURNING id, title, v_type, maturity_date, created_at`,
        [title.trim(), maturity_date, userId]
      );
      const vault = vaultResult.rows[0];

      const memberResult = await client.query(
        `INSERT INTO vault_members (vault_id, user_id, target_amount, contributed_amount, member_role, status)
         VALUES ($1, $2, $3, 0, 'owner', 'active')
         RETURNING target_amount, contributed_amount, member_role, status`,
        [vault.id, userId, target_amount || 0]
      );

      await client.query('COMMIT');

      return res.status(201).json({
        success: true,
        message: 'Group created.',
        data: { ...vault, membership: memberResult.rows[0] },
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    req.log.error({ err: error }, 'Create Group Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * List groups the caller belongs to (any membership status)
 * GET /api/v1/vaults/group
 */
const listGroups = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT v.id, v.title, v.maturity_date, v.created_at,
              vm.member_role, vm.status AS membership_status, vm.target_amount, vm.contributed_amount
       FROM vaults v
       JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = $1
       WHERE v.v_type = 'group'
       ORDER BY v.created_at DESC`,
      [req.user.id]
    );

    return res.status(200).json({ success: true, data: result.rows });
  } catch (error) {
    req.log.error({ err: error }, 'List Groups Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Discover joinable groups by title — the only way to learn a group's id
 * without being told it directly, since :id is a uuid you can't guess.
 * GET /api/v1/vaults/group/discover?search=<title>
 */
const discoverGroups = async (req, res) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    if (!search) {
      return res.status(400).json({ success: false, message: 'search is required.' });
    }

    const result = await db.query(
      `SELECT v.id, v.title, v.maturity_date, v.created_at,
              COUNT(vm2.id) FILTER (WHERE vm2.status = 'active') AS active_member_count
       FROM vaults v
       LEFT JOIN vault_members vm2 ON vm2.vault_id = v.id
       WHERE v.v_type = 'group'
         AND v.title ILIKE '%' || $1 || '%'
         AND NOT EXISTS (
           SELECT 1 FROM vault_members vm
           WHERE vm.vault_id = v.id AND vm.user_id = $2
         )
       GROUP BY v.id, v.title, v.maturity_date, v.created_at
       ORDER BY v.created_at DESC
       LIMIT 20`,
      [search, req.user.id]
    );

    return res.status(200).json({ success: true, data: result.rows });
  } catch (error) {
    req.log.error({ err: error }, 'Discover Groups Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Group dashboard — metrics dynamically calculated from active members
 * GET /api/v1/vaults/group/:id
 */
const getGroupDashboard = async (req, res) => {
  try {
    const vaultId = req.params.id;

    const totalsResult = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'active') AS active_member_count,
         COALESCE(SUM(target_amount) FILTER (WHERE status = 'active'), 0) AS total_target,
         COALESCE(SUM(contributed_amount) FILTER (WHERE status = 'active'), 0) AS pool_balance
       FROM vault_members
       WHERE vault_id = $1`,
      [vaultId]
    );

    const membersResult = await db.query(
      `SELECT u.id AS user_id, u.full_name, u.is_approved, vm.member_role, vm.target_amount, vm.contributed_amount
       FROM vault_members vm
       JOIN users u ON u.id = vm.user_id
       WHERE vm.vault_id = $1 AND vm.status = 'active'
       ORDER BY vm.joined_at ASC`,
      [vaultId]
    );

    return res.status(200).json({
      success: true,
      data: {
        ...req.groupVault,
        ...totalsResult.rows[0],
        your_membership: req.membership,
        active_members: membersResult.rows,
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Get Group Dashboard Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Edit a syndicate group's title and/or maturity_date. Owner only (requireGroupOwner) — an
 * 'admin' member can approve/reject joins but not rename or reschedule the group itself.
 * Individual members' target_amount is unaffected — that's set per-member at join time, not a
 * property of the group itself.
 * PATCH /api/v1/vaults/group/:id
 */
const updateGroup = async (req, res) => {
  try {
    const vaultId = req.params.id;
    const { title, maturity_date } = req.body;

    if (title === undefined && maturity_date === undefined) {
      return res.status(400).json({ success: false, message: 'Provide at least one field to update (title or maturity_date).' });
    }
    if (title !== undefined && !isValidTitle(title)) {
      return res.status(400).json({ success: false, message: 'title must be a non-empty string of at most 120 characters.' });
    }
    if (maturity_date !== undefined && !isFutureDate(maturity_date)) {
      return res.status(400).json({ success: false, message: 'maturity_date must be a valid future date.' });
    }

    const result = await db.query(
      `UPDATE vaults
       SET title = COALESCE($1, title), maturity_date = COALESCE($2::TIMESTAMPTZ, maturity_date)
       WHERE id = $3 AND v_type = 'group'
       RETURNING id, title, v_type, maturity_date, created_by, created_at`,
      [title !== undefined ? title.trim() : null, maturity_date !== undefined ? maturity_date : null, vaultId]
    );

    return res.status(200).json({ success: true, message: 'Group updated.', data: result.rows[0] });
  } catch (error) {
    req.log.error({ err: error }, 'Update Group Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Edit the caller's own individual target within a group — same self-service capability
 * personal vaults already have (PATCH /vaults/personal), just missing here until now. Only an
 * active member can move their own target; contributed_amount (the actual balance) is never
 * editable here, same rule as everywhere else target_amount appears.
 * PATCH /api/v1/vaults/group/:id/target
 */
const updateMemberTarget = async (req, res) => {
  try {
    const vaultId = req.params.id;
    const userId = req.user.id;
    const { target_amount } = req.body;

    if (!isValidAmount(target_amount)) {
      return res.status(400).json({ success: false, message: `A target_amount between 0 and ${MAX_TRANSACTION_AMOUNT} is required.` });
    }
    if (req.membership.status !== 'active') {
      return res.status(403).json({ success: false, message: 'Only active members can edit their target.' });
    }

    const result = await db.query(
      `UPDATE vault_members SET target_amount = $1
       WHERE vault_id = $2 AND user_id = $3 AND status = 'active'
       RETURNING id, target_amount, contributed_amount, member_role, status`,
      [target_amount, vaultId, userId]
    );

    return res.status(200).json({ success: true, message: 'Target updated.', data: result.rows[0] });
  } catch (error) {
    req.log.error({ err: error }, 'Update Member Target Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Request membership in a group with an individual target
 * POST /api/v1/vaults/group/:id/join
 */
const joinGroup = async (req, res) => {
  try {
    const vaultId = req.params.id;
    const userId = req.user.id;
    const { target_amount } = req.body;

    if (!isValidAmount(target_amount)) {
      return res.status(400).json({ success: false, message: `A target_amount between 0 and ${MAX_TRANSACTION_AMOUNT} is required.` });
    }

    const result = await db.query(
      `INSERT INTO vault_members (vault_id, user_id, target_amount, contributed_amount, member_role, status)
       VALUES ($1, $2, $3, 0, 'member', 'pending')
       RETURNING id, target_amount, contributed_amount, member_role, status, joined_at`,
      [vaultId, userId, target_amount]
    );

    return res.status(201).json({
      success: true,
      message: 'Membership requested. Awaiting group admin approval.',
      data: result.rows[0],
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ success: false, message: 'You have already requested or hold membership in this group.' });
    }
    req.log.error({ err: error }, 'Join Group Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * List pending membership requests for a group
 * GET /api/v1/vaults/group/:id/members/pending
 */
const listPendingMembers = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT u.id AS user_id, u.full_name, u.phone_number, u.is_approved, vm.target_amount, vm.joined_at
       FROM vault_members vm
       JOIN users u ON u.id = vm.user_id
       WHERE vm.vault_id = $1 AND vm.status = 'pending'
       ORDER BY vm.joined_at ASC`,
      [req.params.id]
    );

    return res.status(200).json({ success: true, data: result.rows });
  } catch (error) {
    req.log.error({ err: error }, 'List Pending Members Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Approve or reject a pending membership request
 * PATCH /api/v1/vaults/group/:id/members/:userId/status
 */
const updateMemberStatus = async (req, res) => {
  try {
    const { id: vaultId, userId: targetUserId } = req.params;
    const { status } = req.body;

    if (!ALLOWED_STATUS_TRANSITIONS.includes(status)) {
      return res.status(400).json({ success: false, message: `status must be one of: ${ALLOWED_STATUS_TRANSITIONS.join(', ')}.` });
    }

    // :id was already validated by loadGroupVault, but :userId is a second, independent
    // path param never checked — same "invalid input syntax for type uuid" 500 risk.
    if (!isValidUuid(targetUserId)) {
      return res.status(404).json({ success: false, message: 'No pending membership request found for this user.' });
    }

    const result = await db.query(
      `UPDATE vault_members
       SET status = $1
       WHERE vault_id = $2 AND user_id = $3 AND status = 'pending'
       RETURNING id, user_id, target_amount, status`,
      [status, vaultId, targetUserId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'No pending membership request found for this user.' });
    }

    return res.status(200).json({
      success: true,
      message: `Membership ${status}.`,
      data: result.rows[0],
    });
  } catch (error) {
    req.log.error({ err: error }, 'Update Member Status Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = {
  createGroup,
  listGroups,
  discoverGroups,
  getGroupDashboard,
  updateGroup,
  updateMemberTarget,
  joinGroup,
  listPendingMembers,
  updateMemberStatus,
};
