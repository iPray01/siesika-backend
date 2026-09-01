const rateLimit = require('express-rate-limit');
const PgRateLimitStore = require('./pgRateLimitStore');

const jsonRateLimitHandler = (req, res) => {
  res.status(429).json({ success: false, message: 'Too many requests. Please try again later.' });
};

// Backed by Postgres (rate_limit_windows), not the in-memory default — a plain in-memory
// store can't enforce a limit across Vercel's serverless function instances, which don't
// share memory with each other. See middleware/pgRateLimitStore.js.

// Tight limit on credential/OTP endpoints — the primary defense against brute-force
// login, credential stuffing, and reset-OTP guessing (OTP itself has ~16.7M combinations
// but is only safe if guessing is rate-limited).
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  store: new PgRateLimitStore({ prefix: 'auth' }),
});

// Looser general limit across the rest of the API, mostly against scripted abuse/DoS.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  store: new PgRateLimitStore({ prefix: 'api' }),
});

module.exports = { authLimiter, apiLimiter };
