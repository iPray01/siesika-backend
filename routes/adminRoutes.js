// routes/adminRoutes.js
const express = require('express');
const router = express.Router();
const {
  listPendingUsers,
  approveUser,
  rejectUser,
  getPlatformMetrics,
  listUsers,
  suspendUser,
  listAllTransactions,
  listFailedTransactions,
} = require('../controllers/adminController');
const { verifyToken, requireSuperAdmin, requireAdminStaff } = require('../middleware/auth');

// --- Sprint 01 scope exception: minimal approval gate only. ---
router.get('/users/pending', verifyToken, requireSuperAdmin, listPendingUsers);
router.patch('/users/:id/approve', verifyToken, requireSuperAdmin, approveUser);
router.patch('/users/:id/reject', verifyToken, requireSuperAdmin, rejectUser);

// --- Sprint 05: platform operations & Super Admin controls ---
router.get('/platform-metrics', verifyToken, requireSuperAdmin, getPlatformMetrics);
router.get('/users', verifyToken, requireAdminStaff, listUsers);
router.patch('/users/:id/suspend', verifyToken, requireSuperAdmin, suspendUser);
router.get('/transactions', verifyToken, requireSuperAdmin, listAllTransactions);
router.get('/transactions/failed', verifyToken, requireSuperAdmin, listFailedTransactions);

module.exports = router;
