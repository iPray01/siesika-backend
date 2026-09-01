const rateLimit = require('express-rate-limit');

const jsonRateLimitHandler = (req, res) => {
  res.status(429).json({ success: false, message: 'Too many requests. Please try again later.' });
};

// Tight limit on credential/OTP endpoints — the primary defense against brute-force
// login, credential stuffing, and reset-OTP guessing (OTP itself has ~16.7M combinations
// but is only safe if guessing is rate-limited).
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
});

// Looser general limit across the rest of the API, mostly against scripted abuse/DoS.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
});

module.exports = { authLimiter, apiLimiter };
