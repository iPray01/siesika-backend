// routes/vaultRoutes.js
const express = require('express');
const router = express.Router();
const { createPersonalVault, getPersonalVault, updatePersonalVault } = require('../controllers/vaultController');
const { requestWithdrawal, confirmWithdrawal } = require('../controllers/paymentController');
const { verifyToken, requireApproved } = require('../middleware/auth');

router.post('/personal', verifyToken, createPersonalVault);
router.get('/personal', verifyToken, getPersonalVault);
router.patch('/personal', verifyToken, updatePersonalVault);
router.post('/personal/withdraw', verifyToken, requireApproved, requestWithdrawal);
router.post('/personal/withdraw/confirm', verifyToken, requireApproved, confirmWithdrawal);

module.exports = router;
