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

  async increment(key) {
    const windowStartMs = this._windowStart();
    const windowStart = new Date(windowStartMs);
    const resetTime = new Date(windowStartMs + this.windowMs);

    const result = await db.query(
      `INSERT INTO rate_limit_windows (rl_key, window_start, hits)
       VALUES ($1, $2, 1)
       ON CONFLICT (rl_key, window_start) DO UPDATE SET hits = rate_limit_windows.hits + 1
       RETURNING hits`,
      [this._key(key), windowStart]
    );

    this._maybeCleanup();

    return { totalHits: result.rows[0].hits, resetTime };
  }

  async decrement(key) {
    const windowStart = new Date(this._windowStart());
    await db.query(
      `UPDATE rate_limit_windows SET hits = GREATEST(hits - 1, 0) WHERE rl_key = $1 AND window_start = $2`,
      [this._key(key), windowStart]
    );
  }

  async resetKey(key) {
    await db.query(`DELETE FROM rate_limit_windows WHERE rl_key = $1`, [this._key(key)]);
  }

  async get(key) {
    const windowStartMs = this._windowStart();
    const result = await db.query(
      `SELECT hits FROM rate_limit_windows WHERE rl_key = $1 AND window_start = $2`,
      [this._key(key), new Date(windowStartMs)]
    );
    if (result.rows.length === 0) return undefined;
    return { totalHits: result.rows[0].hits, resetTime: new Date(windowStartMs + this.windowMs) };
  }
}

module.exports = PgRateLimitStore;
