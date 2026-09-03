// routes/authRoutes.js
const express = require('express');
const router = express.Router();
const {
  register,
  verifyRegistrationOtp,
  resendRegistrationOtp,
  verifyEmail,
  resendEmailOtp,
  verifyEmailLink,
  login,
  forgotPassword,
  resetPassword,
  logout
} = require('../controllers/authController');
const { verifyToken } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rateLimiters');

// --- Public Authentication Routes ---
// authLimiter: brute-force / credential-stuffing / OTP-guessing defense.
router.post('/register', authLimiter, register);
router.post('/verify-registration-otp', authLimiter, verifyRegistrationOtp);
router.post('/register/resend-otp', authLimiter, resendRegistrationOtp);
router.post('/login', authLimiter, login);
router.post('/forgot-password', authLimiter, forgotPassword);
router.post('/reset-password', authLimiter, resetPassword);

// --- Authenticated Session Routes ---
router.post('/logout', verifyToken, logout);
// Bearer-token protected (unlike the phone-verification pair) — every caller already has a
// session by the time an email OTP exists (registration issues a token immediately).
router.post('/verify-email', authLimiter, verifyToken, verifyEmail);
router.post('/verify-email/resend', authLimiter, verifyToken, resendEmailOtp);
// Public (opened directly from an email client, no session guaranteed) — the one-click
// "Verify my email" button in the email itself. Same authLimiter as every other OTP endpoint.
router.get('/verify-email/link', authLimiter, verifyEmailLink);

module.exports = router;