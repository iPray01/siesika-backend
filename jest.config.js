module.exports = {
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.js'],
  // Forces SMS/email sandbox mode on before any app code loads .env itself — see
  // tests/jest.env.js and tests/README.md.
  setupFiles: ['<rootDir>/tests/jest.env.js'],
  // Integration tests hit the real local Postgres (see tests/README.md) — bcrypt hashing
  // and multi-statement DB transactions are slower than the 5s Jest default.
  testTimeout: 15000,
  // Belt-and-suspenders: the pg Pool is closed explicitly in each integration file's
  // afterAll, but forceExit guards against a straggler connection keeping Jest alive.
  forceExit: true,
  // Integration files share one real Postgres-backed rate limiter (middleware/pgRateLimitStore.js)
  // keyed globally, not per test file. `npm test` runs `jest --runInBand` specifically so files
  // never register/login concurrently against it — but that flag only applies to that one script.
  // Any other invocation (an IDE's Jest runner, a bare `npx jest`) defaults to parallel workers,
  // which trips the shared 15-minute window and cascades into `undefined` auth-response errors
  // across every integration file. Setting it here makes serial execution the default no matter
  // how Jest is invoked, instead of relying on every caller to remember `--runInBand`.
  maxWorkers: 1,
};
