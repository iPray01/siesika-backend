// routes/cronRoutes.js
const express = require('express');
const router = express.Router();
const { processVaultPayouts } = require('../controllers/cronController');
const { requireCronSecret } = require('../middleware/cron');

router.get('/vault-payouts', requireCronSecret, processVaultPayouts);

module.exports = router;
