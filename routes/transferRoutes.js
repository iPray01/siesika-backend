// routes/transferRoutes.js
const express = require('express');
const router = express.Router();
const { internalTransfer } = require('../controllers/transferController');
const { verifyToken, requireApproved } = require('../middleware/auth');

router.post('/internal', verifyToken, requireApproved, internalTransfer);

module.exports = router;
