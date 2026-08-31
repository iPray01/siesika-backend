// routes/adminRoutes.js
const express = require('express');
const router = express.Router();
const { listPendingUsers, approveUser } = require('../controllers/adminController');
const { verifyToken, requireSuperAdmin } = require('../middleware/auth');

// --- Sprint 01 scope exception: minimal approval gate only. ---
// --- Full admin operations (metrics, search, suspend) ship in Sprint 05. ---
router.get('/users/pending', verifyToken, requireSuperAdmin, listPendingUsers);
router.patch('/users/:id/approve', verifyToken, requireSuperAdmin, approveUser);

module.exports = router;
