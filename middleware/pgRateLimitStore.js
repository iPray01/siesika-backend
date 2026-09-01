const db = require('../config/db');
const logger = require('../utils/logger');

// Cleanup runs opportunistically (a small fraction of increments), not on every request —
// it must never add latency to the hot path. Old rows are otherwise never revisited once
// their window passes, so the table would grow forever.
const CLEANUP_PROBABILITY = 0.01;

// Fixed-window counter store for express-rate-limit, backed by Postgres instead of the
// default in-memory Map — see rate_limit_windows in db/init.sql for why: Vercel serverless
// function instances don't share memory, so an in-memory store can't enforce a limit across
// them. Implements the Store interface from express-rate-limit's TypeScript definitions
// (init/increment/decrement/resetKey/get) — see node_modules/express-rate-limit/dist/index.d.ts.
class PgRateLimitStore {
  constructor({ prefix = 'rl' } = {}) {
    this.prefix = prefix;
    this.windowMs = 60_000; // overwritten by init() with the real configured window
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  _windowStart(now = Date.now()) {
    return Math.floor(now / this.windowMs) * this.windowMs;
  }

  _key(key) {
    return `${this.prefix}:${key}`;
  }

  _maybeCleanup() {
    if (Math.random() > CLEANUP_PROBABILITY) return;
    // Fire-and-forget — errors are caught internally so this never rejects or blocks a request.
    db.query(`DELETE FROM rate_limit_windows WHERE window_start < NOW() - INTERVAL '1 day'`)
      .catch((error) => logger.error({ err: error }, 'Rate Limit Cleanup Error'));
  }

  // increment() runs on the hot path for every single request (mounted globally in
  // api/index.js before any route handler) — if the DB is slow or unreachable and this
  // throws, express-rate-limit's own middleware doesn't catch it, so the error propagates
  // and 500s *every* request through the whole API, including fully static ones like the
  // /api/v1 reference page. A rate limiter is defense-in-depth; its own infrastructure
  // failing must never become the reason the entire API goes down. Fail OPEN — allow the
  // request through and log loudly — rather than fail closed.
  async increment(key) {
    const windowStartMs = this._windowStart();
    const windowStart = new Date(windowStartMs);
    const resetTime = new Date(windowStartMs + this.windowMs);

    try {
      const result = await db.query(
        `INSERT INTO rate_limit_windows (rl_key, window_start, hits)
         VALUES ($1, $2, 1)
         ON CONFLICT (rl_key, window_start) DO UPDATE SET hits = rate_limit_windows.hits + 1
         RETURNING hits`,
        [this._key(key), windowStart]
      );

      this._maybeCleanup();

      return { totalHits: result.rows[0].hits, resetTime };
    } catch (error) {
      logger.error({ err: error }, 'Rate Limit Store Increment Error — failing open, request allowed');
      // express-rate-limit validates totalHits as a positive integer — 0 fails that
      // validation (ERR_ERL_INVALID_HITS). 1 is both valid and correctly permissive: it
      // reads as "first hit of a window we can't verify," never triggering a block.
      return { totalHits: 1, resetTime: undefined };
    }
  }

  async decrement(key) {
    const windowStart = new Date(this._windowStart());
    try {
      await db.query(
        `UPDATE rate_limit_windows SET hits = GREATEST(hits - 1, 0) WHERE rl_key = $1 AND window_start = $2`,
        [this._key(key), windowStart]
      );
    } catch (error) {
      logger.error({ err: error }, 'Rate Limit Store Decrement Error');
    }
  }

  async resetKey(key) {
    try {
      await db.query(`DELETE FROM rate_limit_windows WHERE rl_key = $1`, [this._key(key)]);
    } catch (error) {
      logger.error({ err: error }, 'Rate Limit Store ResetKey Error');
    }
  }

  async get(key) {
    const windowStartMs = this._windowStart();
    try {
      const result = await db.query(
        `SELECT hits FROM rate_limit_windows WHERE rl_key = $1 AND window_start = $2`,
        [this._key(key), new Date(windowStartMs)]
      );
      if (result.rows.length === 0) return undefined;
      return { totalHits: result.rows[0].hits, resetTime: new Date(windowStartMs + this.windowMs) };
    } catch (error) {
      logger.error({ err: error }, 'Rate Limit Store Get Error');
      return undefined;
    }
  }
}

module.exports = PgRateLimitStore;
