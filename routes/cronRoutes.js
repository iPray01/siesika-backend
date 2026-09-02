// routes/cronRoutes.js
const express = require('express');
const router = express.Router();
const { processVaultPayouts, retryPendingPayouts } = require('../controllers/cronController');
const { requireCronSecret } = require('../middleware/cron');

router.get('/vault-payouts', requireCronSecret, processVaultPayouts);
router.get('/retry-payouts', requireCronSecret, retryPendingPayouts);

module.exports = router;
