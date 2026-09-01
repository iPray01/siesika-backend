const crypto = require('crypto');

// Verifies the Authorization: Bearer <CRON_SECRET> header Vercel Cron sends. Not a user
// JWT — a single shared secret, so it's compared in constant time for the same reason
// the Paystack webhook signature is (see utils/paystack.js verifyWebhookSignature).
const requireCronSecret = (req, res, next) => {
  const authHeader = req.headers.authorization;
  const cronSecret = process.env.CRON_SECRET;

  if (!authHeader || !authHeader.startsWith('Bearer ') || !cronSecret) {
    return res.status(401).json({ success: false, message: 'Access denied.' });
  }

  const provided = authHeader.slice('Bearer '.length);
  const expectedBuf = Buffer.from(cronSecret);
  const providedBuf = Buffer.from(provided);

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(401).json({ success: false, message: 'Access denied.' });
  }

  next();
};

module.exports = { requireCronSecret };
