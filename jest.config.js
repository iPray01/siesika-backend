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
};
