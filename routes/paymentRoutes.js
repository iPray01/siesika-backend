// routes/paymentRoutes.js
const express = require('express');
const router = express.Router();
const { initializeDeposit, submitDepositOtp } = require('../controllers/paymentController');
const { verifyToken, requireApproved } = require('../middleware/auth');

router.post('/deposit/initialize', verifyToken, requireApproved, initializeDeposit);
router.post('/deposit/submit-otp', verifyToken, requireApproved, submitDepositOtp);

module.exports = router;
