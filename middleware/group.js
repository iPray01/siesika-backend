const db = require('../config/db');
const { isValidUuid } = require('../utils/validators');

// Loads the group vault named by :id onto req.groupVault, or 404s. Shared by every
// route below the /vaults/group/:id prefix so each doesn't repeat the lookup.
const loadGroupVault = async (req, res, next) => {
  try {
    const { id } = req.params;

    // A malformed id (e.g. a group name typed into this slot, not knowing the actual id)
    // would otherwise reach the query below and throw "invalid input syntax for type uuid"
    // — a raw Postgres error the generic catch turns into an unhelpful 500. Treated the same
    // as "not found" rather than a distinct 400: there's no meaningful difference to the
    // caller between a well-formed id that doesn't exist and one that was never valid.
    if (!isValidUuid(id)) {
      return res.status(404).json({ success: false, message: 'Group not found.' });
    }

    const result = await db.query(
      `SELECT id, title, v_type, maturity_date, created_by, created_at FROM vaults WHERE id = $1 AND v_type = 'group'`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found.' });
    }

    req.groupVault = result.rows[0];
    next();
  } catch (error) {
    req.log.error({ err: error }, 'Load Group Vault Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

// Any pending or active membership counts as "belongs to this group" for viewing purposes.
// Must run after loadGroupVault.
const requireGroupMember = async (req, res, next) => {
  try {
    const result = await db.query(
      `SELECT id, member_role, status, target_amount, contributed_amount
       FROM vault_members WHERE vault_id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    const membership = result.rows[0];

    if (!membership || !['pending', 'active'].includes(membership.status)) {
      return res.status(403).json({ success: false, message: 'You are not a member of this group.' });
    }

    req.membership = membership;
    next();
  } catch (error) {
    req.log.error({ err: error }, 'Require Group Member Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

// Only an active owner/admin of this specific group — an admin of one group has no
// standing over any other group. Must run after loadGroupVault.
const requireGroupAdmin = async (req, res, next) => {
  try {
    const result = await db.query(
      `SELECT id, member_role, status
       FROM vault_members WHERE vault_id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    const membership = result.rows[0];

    if (!membership || membership.status !== 'active' || !['owner', 'admin'].includes(membership.member_role)) {
      return res.status(403).json({ success: false, message: 'Group admin rights required.' });
    }

    req.membership = membership;
    next();
  } catch (error) {
    req.log.error({ err: error }, 'Require Group Admin Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

// Only the active owner of this specific group — stricter than requireGroupAdmin, which also
// lets an 'admin' member through. Used for edits (title/maturity_date) that should stay with
// whoever created the group, not delegate to every admin. Must run after loadGroupVault.
const requireGroupOwner = async (req, res, next) => {
  try {
    const result = await db.query(
      `SELECT id, member_role, status
       FROM vault_members WHERE vault_id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    const membership = result.rows[0];

    if (!membership || membership.status !== 'active' || membership.member_role !== 'owner') {
      return res.status(403).json({ success: false, message: 'Only the group owner can do this.' });
    }

    req.membership = membership;
    next();
  } catch (error) {
    req.log.error({ err: error }, 'Require Group Owner Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = { loadGroupVault, requireGroupMember, requireGroupAdmin, requireGroupOwner };
