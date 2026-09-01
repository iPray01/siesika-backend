const { Pool } = require('pg');
require('dotenv').config();

// Check if the URL points to a local database
const isLocal = process.env.DATABASE_URL.includes('localhost');

// Serverless-safe pool sizing: on Vercel, each function instance runs its own Node
// process with its own Pool. A concurrent burst of invocations each opening pg's
// default max of 10 connections multiplies fast enough to exhaust Neon's connection
// cap. A small per-instance max, combined with using Neon's *pooled* connection
// string (the "-pooler" hostname Neon issues alongside the direct one) for
// DATABASE_URL in production — which multiplexes many client connections onto far
// fewer actual Postgres backends via PgBouncer on Neon's side — is what actually
// fixes this without changing drivers. See README "Database & Connection Pooling".
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  max: isLocal ? 10 : 3,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000,
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
};
