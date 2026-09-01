// routes/webhookRoutes.js
const express = require('express');
const router = express.Router();
const { paystackWebhook } = require('../controllers/paymentController');

// No verifyToken — Paystack calls this directly. Authenticity is verified via
// the x-paystack-signature header (see utils/paystack.js verifyWebhookSignature).
router.post('/paystack', paystackWebhook);

module.exports = router;
