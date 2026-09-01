// routes/vaultRoutes.js
const express = require('express');
const router = express.Router();
const { createPersonalVault, getPersonalVault } = require('../controllers/vaultController');
const { withdraw } = require('../controllers/paymentController');
const { verifyToken, requireApproved } = require('../middleware/auth');

router.post('/personal', verifyToken, createPersonalVault);
router.get('/personal', verifyToken, getPersonalVault);
router.post('/personal/withdraw', verifyToken, requireApproved, withdraw);

module.exports = router;
