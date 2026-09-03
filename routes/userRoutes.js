// routes/userRoutes.js
const express = require('express');
const router = express.Router();
const { getMe, updateMe, confirmPhoneUpdate, confirmEmailUpdate } = require('../controllers/authController');
const { verifyToken } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rateLimiters');

// --- Authenticated Profile Routes ---
router.get('/me', verifyToken, getMe);
router.put('/me', verifyToken, updateMe);
// authLimiter on top of the global apiLimiter — both are OTP-guessing targets, same as
// /auth/verify-email.
router.post('/me/confirm-phone-update', authLimiter, verifyToken, confirmPhoneUpdate);
router.post('/me/confirm-email-update', authLimiter, verifyToken, confirmEmailUpdate);

module.exports = router;
