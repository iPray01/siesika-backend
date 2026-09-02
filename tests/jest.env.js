const path = require('path');

// Runs before the test framework is installed for every test file, and before any
// application module gets a chance to call `dotenv.config()` itself — dotenv never
// overwrites a variable that's already in process.env, so this locks SMS/email sandbox
// mode on for the whole test run regardless of what .env has them set to. See
// tests/README.md "Test safety: sandbox mode is forced on".
require('dotenv').config({ path: path.join(__dirname, '..', '.env.test') });
