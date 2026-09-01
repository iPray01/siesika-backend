const pino = require('pino');

// LOG_LEVEL: trace, debug, info, warn, error, fatal, silent. Defaults to 'info' in
// production, 'debug' locally, so dev sees more without needing to set anything.
const level = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug');

// Pretty-printed, colorized output locally; structured JSON lines everywhere else. JSON
// is what actually matters for production — Vercel's log viewer (and any future log
// aggregator or error-tracking service wired in later, e.g. Sentry) can parse a JSON
// line's fields directly, unlike the free-form `console.error('X:', err)` strings this
// replaced.
const isLocal = process.env.NODE_ENV !== 'production';

const logger = pino({
  level,
  transport: isLocal
    ? {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
      }
    : undefined,
});

module.exports = logger;
