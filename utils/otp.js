const crypto = require('crypto');

// Shared by every OTP-gated flow (registration, password reset, withdrawal confirmation) so
// the format and validity window stay identical everywhere rather than drifting per-feature.
const OTP_VALIDITY_MS = 15 * 60 * 1000; // 15 minutes

// 6-character alphanumeric, e.g. "7F3D9A" — matches utils/validators.js's isValidOtp.
const generateOtp = () => crypto.randomBytes(3).toString('hex').toUpperCase();

module.exports = { OTP_VALIDITY_MS, generateOtp };
