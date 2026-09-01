// routes/paymentRoutes.js
const express = require('express');
const router = express.Router();
const { initializeDeposit } = require('../controllers/paymentController');
const { verifyToken, requireApproved } = require('../middleware/auth');

router.post('/deposit/initialize', verifyToken, requireApproved, initializeDeposit);

module.exports = router;
