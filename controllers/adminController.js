const db = require('../config/db');

/**
 * List users pending admin approval
 * GET /api/v1/admin/users/pending
 */
const listPendingUsers = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, created_at
       FROM users
       WHERE is_approved = FALSE
       ORDER BY created_at ASC`
    );

    return res.status(200).json({ success: true, data: result.rows });
  } catch (error) {
    console.error('List Pending Users Error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Approve a registered user so they can start transacting
 * PATCH /api/v1/admin/users/:id/approve
 */
const approveUser = async (req, res) => {
  try {
    const { id } = req.params;

    const result = await db.query(
      `UPDATE users
       SET is_approved = TRUE, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, updated_at`,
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
    console.error('Approve User Error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = {
  listPendingUsers,
  approveUser,
};
