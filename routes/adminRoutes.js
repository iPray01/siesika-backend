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
  listPendingWithdrawals,
  approveWithdrawal,
  rejectWithdrawal,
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

// --- Withdrawal approval — every personal vault withdrawal now requires this before Paystack
// ever sees it. Approval checks the live Paystack balance and pays out instantly when funded. ---
router.get('/withdrawals/pending', verifyToken, requireSuperAdmin, listPendingWithdrawals);
router.patch('/withdrawals/:id/approve', verifyToken, requireSuperAdmin, approveWithdrawal);
router.patch('/withdrawals/:id/reject', verifyToken, requireSuperAdmin, rejectWithdrawal);

module.exports = router;
