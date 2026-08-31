const crypto = require('crypto');

// Generate a cryptographically secure 64-character JWT secret
const jwtSecret = crypto.randomBytes(32).toString('hex');

// Generate a high-entropy cron secret for securing Vercel serverless triggers
const cronSecret = crypto.randomBytes(24).toString('hex');

console.log('==================================================');
console.log(' SIEIKA SECURE CREDENTIAL GENERATOR ');
console.log('==================================================\n');
console.log('JWT_SECRET:');
console.log(jwtSecret);
console.log('\nCRON_SECRET:');
console.log(cronSecret);
console.log('\n==================================================');
console.log('Copy these values directly into your .env or Vercel settings.');