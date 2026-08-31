// routes/authRoutes.js
const express = require('express');
const router = express.Router();
const {
  register,
  login,
  forgotPassword,
  resetPassword,
  logout
} = require('../controllers/authController');
const { verifyToken } = require('../middleware/auth');

// --- Public Authentication Routes ---
router.post('/register', register);
router.post('/login', login);
router.post('/forgot-password', forgotPassword);
router.post('/reset-password', resetPassword);

// --- Authenticated Session Route ---
router.post('/logout', verifyToken, logout);

module.exports = router;