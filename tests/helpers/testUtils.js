const db = require('../../config/db');

// All test-created phone numbers live under this prefix so cleanup can never touch a
// real user, no matter how the tests are run or what's already in the DB.
const TEST_PHONE_PREFIX = '0499';
let counter = 0;

// 10-digit local format (0 + 9 digits), matching utils/validators.js's PHONE_REGEX.
const uniquePhone = () => {
  counter += 1;
  return `${TEST_PHONE_PREFIX}${String(Date.now()).slice(-3)}${String(counter).padStart(3, '0')}`;
};

// Deletes everything under a test phone number, respecting FK order.
const cleanupUser = async (phoneNumber) => {
  const userResult = await db.query('SELECT id FROM users WHERE phone_number = $1', [phoneNumber]);
  if (userResult.rows.length === 0) return;
  const userId = userResult.rows[0].id;

  await db.query('DELETE FROM transactions WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM vault_members WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM vaults WHERE created_by = $1', [userId]);
  await db.query('DELETE FROM users WHERE id = $1', [userId]);
};

const cleanupAllTestUsers = async () => {
  const result = await db.query('SELECT id FROM users WHERE phone_number LIKE $1', [`${TEST_PHONE_PREFIX}%`]);
  for (const row of result.rows) {
    await db.query('DELETE FROM transactions WHERE user_id = $1', [row.id]);
    await db.query('DELETE FROM vault_members WHERE user_id = $1', [row.id]);
    await db.query('DELETE FROM vaults WHERE created_by = $1', [row.id]);
  }
  await db.query('DELETE FROM users WHERE phone_number LIKE $1', [`${TEST_PHONE_PREFIX}%`]);
};

// Auth endpoints share a Postgres-backed rate limit (see middleware/pgRateLimitStore.js).
// A prior test run (or another suite in the same window) can leave the counter primed,
// so integration suites that hit /auth/* repeatedly clear it first for determinism.
const clearAuthRateLimit = async () => {
  await db.query(`DELETE FROM rate_limit_windows WHERE rl_key LIKE 'auth:%'`);
};

module.exports = { TEST_PHONE_PREFIX, uniquePhone, cleanupUser, cleanupAllTestUsers, clearAuthRateLimit };
