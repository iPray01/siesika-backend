// routes/transactionRoutes.js
const express = require('express');
const router = express.Router();
const { listTransactions } = require('../controllers/paymentController');
const { verifyToken } = require('../middleware/auth');

router.get('/', verifyToken, listTransactions);

module.exports = router;
