const db = require('../config/db');
const { MAX_TRANSACTION_AMOUNT, isValidTitle } = require('../utils/validators');

/**
 * Create the authenticated user's Personal Susu vault
 * POST /api/v1/vaults/personal
 */
const createPersonalVault = async (req, res) => {
  try {
    const userId = req.user.id;
    const { title, target_amount, maturity_date } = req.body;

    // Number.isFinite (not isNaN) so "Infinity"/1e999 are rejected, not just NaN.
    if (
      target_amount !== undefined &&
      (!Number.isFinite(Number(target_amount)) || Number(target_amount) < 0 || Number(target_amount) > MAX_TRANSACTION_AMOUNT)
    ) {
      return res.status(400).json({ success: false, message: `target_amount must be between 0 and ${MAX_TRANSACTION_AMOUNT}.` });
    }

    // isValidTitle rejects empty/whitespace-only strings too, not just overlong ones —
    // the earlier inline check here let "   " through and stored it as "".
    if (title !== undefined && !isValidTitle(title)) {
      return res.status(400).json({ success: false, message: 'title must be a non-empty string of at most 120 characters.' });
    }

    const existing = await db.query(
      `SELECT id FROM vaults WHERE created_by = $1 AND v_type = 'personal'`,
      [userId]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ success: false, message: 'You already have a personal vault.' });
    }

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const vaultResult = await client.query(
        `INSERT INTO vaults (title, v_type, maturity_date, created_by)
         VALUES ($1, 'personal', $2, $3)
         RETURNING id, title, v_type, maturity_date, created_at`,
        [title ? title.trim() : 'My Susu Vault', maturity_date || null, userId]
      );
      const vault = vaultResult.rows[0];

      const memberResult = await client.query(
        `INSERT INTO vault_members (vault_id, user_id, target_amount, contributed_amount, member_role, status)
         VALUES ($1, $2, $3, 0, 'owner', 'active')
         RETURNING target_amount, contributed_amount`,
        [vault.id, userId, target_amount || 0]
      );

      await client.query('COMMIT');

      return res.status(201).json({
        success: true,
        message: 'Personal vault created.',
        data: {
          ...vault,
          target_amount: memberResult.rows[0].target_amount,
          balance: memberResult.rows[0].contributed_amount,
        },
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ success: false, message: 'You already have a personal vault.' });
    }
    req.log.error({ err: error }, 'Create Personal Vault Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Fetch the authenticated user's Personal Susu vault
 * GET /api/v1/vaults/personal
 */
const getPersonalVault = async (req, res) => {
  try {
    const userId = req.user.id;

    const result = await db.query(
      `SELECT v.id, v.title, v.v_type, v.maturity_date, v.created_at,
              vm.target_amount, vm.contributed_amount AS balance, vm.status
       FROM vaults v
       JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = $1
       WHERE v.created_by = $1 AND v.v_type = 'personal'`,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'No personal vault found. Create one first.' });
    }

    return res.status(200).json({ success: true, data: result.rows[0] });
  } catch (error) {
    req.log.error({ err: error }, 'Get Personal Vault Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = { createPersonalVault, getPersonalVault };
