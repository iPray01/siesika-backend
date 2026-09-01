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
// Node's `autoSelectFamily` (Happy Eyeballs, on by default since Node 20) races a
// parallel IPv6 attempt alongside IPv4 when connecting by hostname. Neon's pooler
// hostname resolves to both families; in networks where the IPv6 path is unreachable,
// that race is one source of AggregateError connection failures. Forcing IPv4-only
// removes that specific failure mode. (It is not a complete fix for every possible
// connectivity issue between the Node pg driver and a remote host — just this one.)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  max: isLocal ? 10 : 3,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000,
  ...(isLocal ? {} : { family: 4, autoSelectFamily: false }),
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
};
