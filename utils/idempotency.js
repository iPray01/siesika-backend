const db = require('../config/db');
const { isValidIdempotencyKey, MAX_IDEMPOTENCY_KEY_LENGTH } = require('./validators');

const IDEMPOTENCY_HEADER = 'idempotency-key';

// Reads and validates the Idempotency-Key header. Absent is fine (no dedup requested) —
// only a *present but malformed* key is an error, so this stays fully backward compatible
// with callers that don't send one.
const readIdempotencyKey = (req) => {
  const raw = req.headers[IDEMPOTENCY_HEADER];
  if (raw === undefined) return { key: null, error: null };
  if (!isValidIdempotencyKey(raw)) {
    return { key: null, error: `Idempotency-Key header must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.` };
  }
  return { key: raw.trim(), error: null };
};

const findByIdempotencyKey = (userId, key) => {
  return db.query(
    `SELECT id, user_id, source_vault_id, destination_vault_id, amount, gateway_fee,
            tx_type, status, gateway_reference, failure_reason, created_at
     FROM transactions
     WHERE user_id = $1 AND idempotency_key = $2`,
    [userId, key]
  );
};

// Postgres error code for a unique_violation — thrown by idx_transactions_idempotency
// when two requests carrying the same key race past the pre-check above.
const isIdempotencyConflict = (error) => error && error.code === '23505' && error.constraint === 'idx_transactions_idempotency';

module.exports = { IDEMPOTENCY_HEADER, readIdempotencyKey, findByIdempotencyKey, isIdempotencyConflict };
