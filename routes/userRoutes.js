// routes/userRoutes.js
const express = require('express');
const router = express.Router();
const { getMe, updateMe } = require('../controllers/authController');
const { verifyToken } = require('../middleware/auth');

// --- Authenticated Profile Routes ---
router.get('/me', verifyToken, getMe);
router.put('/me', verifyToken, updateMe);

module.exports = router;
