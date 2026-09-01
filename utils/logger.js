const pino = require('pino');

// LOG_LEVEL: trace, debug, info, warn, error, fatal, silent. Defaults to 'info' in
// production, 'debug' locally, so dev sees more without needing to set anything.
const level = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug');

// Always plain JSON — no `transport` option here. pino's transport mechanism spawns a
// worker_threads Worker that dynamically require()s the target module (e.g. pino-pretty)
// from a real file path; this breaks under any bundler (Vercel bundles serverless
// functions with Rolldown — see the .cjs / _virtual/rolldown_runtime.cjs paths in a
// crash's stack trace), which obscures or inlines that path. When it breaks, pino doesn't
// throw a clear error — it silently hands back a logger missing methods like `.child`,
// which crashed the entire process on the first request in production
// (`TypeError: prevLogger.child is not a function` inside pino-http). Pretty-printing for
// local dev is done by piping this process's stdout through the pino-pretty CLI instead
// (see the "dev" script in package.json) — that runs as a separate OS process, so it can
// never affect what actually ships to production.
const logger = pino({ level });

module.exports = logger;
