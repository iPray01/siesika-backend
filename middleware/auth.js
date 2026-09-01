const jwt = require('jsonwebtoken');
const db = require('../config/db');

// 1. Verify standard JWT bearer token
const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'Access denied. No token provided.' });
    }

    const token = authHeader.split(' ')[1];
    // Pin the algorithm — without this, jsonwebtoken accepts any algorithm the token
    // header claims, which is how algorithm-confusion attacks forge valid-looking tokens.
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });

    // Verify user exists and check suspension status
    const result = await db.query(
      'SELECT id, phone_number, sys_role, is_suspended, is_approved, token_version FROM users WHERE id = $1',
      [decoded.userId]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ success: false, message: 'User session invalid.' });
    }

    const user = result.rows[0];

    // token_version is bumped on every password reset AND every successful login (single
    // active session — see authController.login), instantly invalidating every token
    // issued before it. Otherwise a stolen token would keep working for its full lifetime
    // even after the compromised password is changed, or after a login from elsewhere.
    if (decoded.tokenVersion !== user.token_version) {
      return res.status(401).json({ success: false, message: 'Session invalidated. Please log in again.' });
    }

    if (user.is_suspended) {
      return res.status(403).json({ success: false, message: 'Account is suspended. Contact support.' });
    }

    delete user.token_version; // internal only — never leak it onto req.user consumers/responses
    req.user = user; // Attach user to request payload
    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }
};

// 2. Super Admin Authorization Gate
const requireSuperAdmin = (req, res, next) => {
  if (!req.user || req.user.sys_role !== 'super_admin') {
    return res.status(403).json({ success: false, message: 'Access forbidden. Super Admin rights required.' });
  }
  next();
};

// 2b. Admin Staff Gate — Super Admin or Support Staff (read/search-oriented admin actions).
const requireAdminStaff = (req, res, next) => {
  if (!req.user || !['super_admin', 'support_staff'].includes(req.user.sys_role)) {
    return res.status(403).json({ success: false, message: 'Access forbidden. Admin staff rights required.' });
  }
  next();
};

// 3. Admin-Approval Gate — blocks financial/transacting routes until an admin approves the account.
const requireApproved = (req, res, next) => {
  if (!req.user || !req.user.is_approved) {
    return res.status(403).json({
      success: false,
      message: 'Account pending admin approval. You cannot transact yet.'
    });
  }
  next();
};

module.exports = {
  verifyToken,
  requireSuperAdmin,
  requireAdminStaff,
  requireApproved,
};