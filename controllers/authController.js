const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const {
  isValidPhoneNumber,
  isValidMomoNetwork,
  isValidPassword,
  isValidFullName,
  isValidUsername,
  isValidEmail,
  MIN_PASSWORD_LENGTH,
  MAX_FULL_NAME_LENGTH,
  MAX_USERNAME_LENGTH,
  MAX_EMAIL_LENGTH,
} = require('../utils/validators');
const { sendSms } = require('../utils/sms');
const { sendEmail } = require('../utils/email');
const { OTP_VALIDITY_MS, generateOtp } = require('../utils/otp');

const signToken = (user) =>
  jwt.sign(
    { userId: user.id, sys_role: user.sys_role, tokenVersion: user.token_version },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d', algorithm: 'HS256' }
  );

// Fixed dummy hash so a login attempt for a non-existent phone number still runs bcrypt.compare —
// otherwise "user not found" returns instantly while "wrong password" takes bcrypt's ~100ms,
// letting an attacker enumerate registered phone numbers purely from response timing.
const DUMMY_HASH = '$2a$10$CwTycUXWue0Thq9StjUM0uJ8gJ0v.YrHkMdF6fV5v2VvS3xY2s3Hy';

/**
 * Register a new user
 * POST /api/v1/auth/register
 */
const register = async (req, res) => {
  try {
    const { full_name, username, email, phone_number, momo_network, password } = req.body;

    if (!full_name || !username || !email || !phone_number || !momo_network || !password) {
      return res.status(400).json({
        success: false,
        message: 'Full name, username, email, phone number, MoMo network, and password are required.'
      });
    }

    if (!isValidFullName(full_name)) {
      return res.status(400).json({ success: false, message: `full_name must be non-empty and at most ${MAX_FULL_NAME_LENGTH} characters.` });
    }

    if (!isValidUsername(username)) {
      return res.status(400).json({ success: false, message: `username must be ${3}-${MAX_USERNAME_LENGTH} characters: letters, numbers, and underscores only.` });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({ success: false, message: `Enter a valid email address (max ${MAX_EMAIL_LENGTH} characters).` });
    }

    if (!isValidPhoneNumber(phone_number)) {
      return res.status(400).json({ success: false, message: 'Enter a valid Ghana phone number (e.g. 0551234567).' });
    }

    if (!isValidMomoNetwork(momo_network)) {
      return res.status(400).json({ success: false, message: 'momo_network must be one of MTN, TELECEL, AIRTELTIGO.' });
    }

    if (!isValidPassword(password)) {
      return res.status(400).json({ success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    }

    const trimmedUsername = username.trim();
    const trimmedEmail = email.trim().toLowerCase();
    const trimmedPhone = phone_number.trim();

    const existingUsers = await db.query(
      `SELECT id, phone_number, username, email, phone_verified FROM users
       WHERE phone_number = $1 OR username = $2 OR email = $3`,
      [trimmedPhone, trimmedUsername, trimmedEmail]
    );

    // Resume path: exactly one existing row touched by this submission, and it's the one
    // matching this phone number, and it was never verified. A real production incident
    // caused this: the SMS gateway was silently sandboxed, so a real user's original OTP
    // never arrived, and they had no way to finish registering OR retry — phone/username/
    // email were all "already registered" with no way past it. Since nothing else in the
    // submission collides with any OTHER account (that would have produced a second row, or
    // a different single row, either of which fails this check), it's safe to treat this as
    // the same person retrying: update the existing row in place and issue a fresh OTP,
    // rather than leaving them permanently stuck on a 409.
    const phoneRow = existingUsers.rows.find((u) => u.phone_number === trimmedPhone);
    const isResume = existingUsers.rows.length === 1 && phoneRow && !phoneRow.phone_verified;

    if (existingUsers.rows.length > 0 && !isResume) {
      const conflict = existingUsers.rows[0];
      let message = 'That account detail is already registered.';
      if (conflict.phone_number === trimmedPhone) message = 'Phone number is already registered.';
      else if (conflict.username === trimmedUsername) message = 'Username is already taken.';
      else if (conflict.email === trimmedEmail) message = 'Email is already registered.';
      return res.status(409).json({ success: false, message });
    }

    const salt = await bcrypt.genSalt(10);
    const password_hash = await bcrypt.hash(password, salt);

    const otp = generateOtp();
    const otpExpiresAt = new Date(Date.now() + OTP_VALIDITY_MS);
    const emailOtp = generateOtp();
    const emailOtpExpiresAt = new Date(Date.now() + OTP_VALIDITY_MS);

    const result = isResume
      ? await db.query(
          `UPDATE users
           SET full_name = $1, username = $2, email = $3, momo_network = $4, password_hash = $5,
               registration_otp = $6, registration_otp_expires = $7, email_otp = $8, email_otp_expires = $9,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $10
           RETURNING id, full_name, username, email, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, token_version, created_at`,
          [full_name.trim(), trimmedUsername, trimmedEmail, momo_network.toUpperCase().trim(), password_hash, otp, otpExpiresAt, emailOtp, emailOtpExpiresAt, phoneRow.id]
        )
      : await db.query(
          `INSERT INTO users (full_name, username, email, phone_number, momo_network, password_hash, phone_verified, registration_otp, registration_otp_expires, email_otp, email_otp_expires)
           VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7, $8, $9, $10)
           RETURNING id, full_name, username, email, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, token_version, created_at`,
          [full_name.trim(), trimmedUsername, trimmedEmail, trimmedPhone, momo_network.toUpperCase().trim(), password_hash, otp, otpExpiresAt, emailOtp, emailOtpExpiresAt]
        );

    const newUser = result.rows[0];
    const token = signToken(newUser);
    delete newUser.token_version; // internal only — never leak it in the response body

    const smsMessage = `Your SieSika verification code is: ${otp}. It expires in 15 minutes. Do not share this code with anyone.`;
    const sandboxed = await sendSms(req.log, trimmedPhone, smsMessage);

    // Email verification is optional — it never blocks login (unlike phone_verified) — so a
    // failure here must never fail registration itself. Same sandbox convention as SMS.
    const emailMessage = `Your SieSika email verification code is: ${emailOtp}. It expires in 15 minutes. Do not share this code with anyone.`;
    const emailSandboxed = await sendEmail(req.log, trimmedEmail, 'Verify your SieSika email', emailMessage);

    return res.status(isResume ? 200 : 201).json({
      success: true,
      message: isResume
        ? 'An unverified account with this phone number already existed — details updated and a new verification code sent.'
        : 'Registered. Enter the verification code sent to your phone to activate your account.',
      data: {
        user: newUser,
        token,
        // Dev-only convenience: no real SMS/email was sent, so the OTP is otherwise only
        // visible in server logs or the DB. Never present once the respective sandbox mode is off.
        ...(sandboxed ? { sandbox_otp: otp } : {}),
        ...(emailSandboxed ? { sandbox_email_otp: emailOtp } : {}),
      },
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ success: false, message: 'That account detail is already registered.' });
    }
    req.log.error({ err: error }, 'Registration Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Verify the OTP sent at registration, activating the account
 * POST /api/v1/auth/verify-registration-otp
 */
const verifyRegistrationOtp = async (req, res) => {
  try {
    const { phone_number, otp } = req.body;

    if (!phone_number || !otp) {
      return res.status(400).json({ success: false, message: 'Phone number and OTP are required.' });
    }

    const result = await db.query(
      `SELECT id, registration_otp_expires FROM users WHERE phone_number = $1 AND registration_otp = $2`,
      [phone_number.trim(), otp.trim().toUpperCase()]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid or incorrect verification code.' });
    }

    const user = result.rows[0];
    if (new Date() > new Date(user.registration_otp_expires)) {
      return res.status(400).json({ success: false, message: 'Verification code has expired. Request a new one.' });
    }

    await db.query(
      `UPDATE users
       SET phone_verified = TRUE, registration_otp = NULL, registration_otp_expires = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [user.id]
    );

    return res.status(200).json({ success: true, message: 'Phone number verified. You can now log in.' });
  } catch (error) {
    req.log.error({ err: error }, 'Verify Registration OTP Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Resend the registration verification OTP (e.g. it expired or never arrived)
 * POST /api/v1/auth/register/resend-otp
 */
const resendRegistrationOtp = async (req, res) => {
  try {
    const { phone_number } = req.body;

    if (!phone_number) {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }

    const trimmedPhone = phone_number.trim();
    const result = await db.query(
      `SELECT id, phone_verified FROM users WHERE phone_number = $1`,
      [trimmedPhone]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Phone number not registered. Please register first.' });
    }

    const user = result.rows[0];
    if (user.phone_verified) {
      return res.status(400).json({ success: false, message: 'This account is already verified.' });
    }

    const otp = generateOtp();
    const otpExpiresAt = new Date(Date.now() + OTP_VALIDITY_MS);

    await db.query(
      `UPDATE users SET registration_otp = $1, registration_otp_expires = $2 WHERE id = $3`,
      [otp, otpExpiresAt, user.id]
    );

    const smsMessage = `Your SieSika verification code is: ${otp}. It expires in 15 minutes. Do not share this code with anyone.`;
    const sandboxed = await sendSms(req.log, trimmedPhone, smsMessage);

    return res.status(200).json({
      success: true,
      message: 'Verification code resent.',
      ...(sandboxed ? { data: { sandbox_otp: otp } } : {}),
    });
  } catch (error) {
    req.log.error({ err: error }, 'Resend Registration OTP Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Verify the OTP sent to the caller's own email. Bearer-token protected (unlike the phone
 * verification pair, which is public) — every path that sets an email OTP already runs for an
 * authenticated caller (registration returns a token immediately; a later email change happens
 * via updateMe, itself authenticated), so there's no need to look the user up by email/phone.
 * Purely informational: email_verified never gates login, unlike phone_verified.
 * POST /api/v1/auth/verify-email
 */
const verifyEmail = async (req, res) => {
  try {
    const { otp } = req.body;
    if (!otp) {
      return res.status(400).json({ success: false, message: 'OTP is required.' });
    }

    const result = await db.query(
      `SELECT email_otp_expires FROM users WHERE id = $1 AND email_otp = $2`,
      [req.user.id, otp.trim().toUpperCase()]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid or incorrect verification code.' });
    }
    if (new Date() > new Date(result.rows[0].email_otp_expires)) {
      return res.status(400).json({ success: false, message: 'Verification code has expired. Request a new one.' });
    }

    await db.query(
      `UPDATE users SET email_verified = TRUE, email_otp = NULL, email_otp_expires = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [req.user.id]
    );

    return res.status(200).json({ success: true, message: 'Email verified.' });
  } catch (error) {
    req.log.error({ err: error }, 'Verify Email Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Resend the email verification OTP for the caller's own account.
 * POST /api/v1/auth/verify-email/resend
 */
const resendEmailOtp = async (req, res) => {
  try {
    const result = await db.query(`SELECT email, email_verified FROM users WHERE id = $1`, [req.user.id]);
    const user = result.rows[0];

    if (!user.email) {
      return res.status(400).json({ success: false, message: 'No email is set on this account.' });
    }
    if (user.email_verified) {
      return res.status(400).json({ success: false, message: 'Email is already verified.' });
    }

    const otp = generateOtp();
    const otpExpiresAt = new Date(Date.now() + OTP_VALIDITY_MS);

    await db.query(
      `UPDATE users SET email_otp = $1, email_otp_expires = $2 WHERE id = $3`,
      [otp, otpExpiresAt, req.user.id]
    );

    const emailMessage = `Your SieSika email verification code is: ${otp}. It expires in 15 minutes. Do not share this code with anyone.`;
    const sandboxed = await sendEmail(req.log, user.email, 'Verify your SieSika email', emailMessage);

    return res.status(200).json({
      success: true,
      message: 'Verification code resent.',
      ...(sandboxed ? { data: { sandbox_email_otp: otp } } : {}),
    });
  } catch (error) {
    req.log.error({ err: error }, 'Resend Email OTP Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Authenticate existing user
 * POST /api/v1/auth/login
 */
const login = async (req, res) => {
  try {
    const { phone_number, password } = req.body;

    if (!phone_number || !password) {
      return res.status(400).json({ 
        success: false, 
        message: 'Phone number and password are required.' 
      });
    }

    const result = await db.query(
      `SELECT id, full_name, username, email, phone_number, momo_network, password_hash, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, token_version
       FROM users
       WHERE phone_number = $1`,
      [phone_number.trim()]
    );

    const user = result.rows[0];

    // Always run bcrypt.compare, even for a nonexistent phone number (against a fixed dummy
    // hash), so "no such account" and "wrong password" take the same time — otherwise the
    // fast-path 401 above would let an attacker enumerate registered phone numbers by timing.
    const isMatch = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);

    if (!user || !isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    // Both checked only after the password is confirmed correct — otherwise anyone who
    // merely guesses a valid phone number learns account status without proving they own it.
    if (user.is_suspended) {
      return res.status(403).json({
        success: false,
        message: 'Account suspended. Please contact platform support.'
      });
    }

    if (!user.phone_verified) {
      return res.status(403).json({
        success: false,
        message: 'Phone number not verified. Enter the code sent at registration, or request a new one.'
      });
    }

    // Single active session: bumping token_version here, not just on password reset,
    // means a token issued by any *previous* login (this device or another) stops
    // verifying the instant this one succeeds — verifyToken already rejects any token
    // whose tokenVersion claim doesn't match the current DB value.
    const versionResult = await db.query(
      `UPDATE users SET token_version = token_version + 1 WHERE id = $1 RETURNING token_version`,
      [user.id]
    );
    user.token_version = versionResult.rows[0].token_version;

    const token = signToken(user);
    delete user.password_hash;
    delete user.token_version;

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      data: {
        user,
        token,
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Login Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Fetch authenticated user profile
 * GET /api/v1/users/me
 */
const getMe = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, full_name, username, email, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, created_at, updated_at
       FROM users
       WHERE id = $1`,
      [req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    return res.status(200).json({ 
      success: true, 
      data: result.rows[0] 
    });
  } catch (error) {
    req.log.error({ err: error }, 'Profile Fetch Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Update authenticated user profile
 * PUT /api/v1/users/me
 */
const updateMe = async (req, res) => {
  try {
    const { full_name, username, email, momo_network, phone_number } = req.body;
    const userId = req.user.id;

    if (!full_name && !username && !email && !momo_network && !phone_number) {
      return res.status(400).json({
        success: false,
        message: 'Provide at least one field to update (full_name, username, email, momo_network, or phone_number).'
      });
    }

    if (full_name && !isValidFullName(full_name)) {
      return res.status(400).json({ success: false, message: `full_name must be non-empty and at most ${MAX_FULL_NAME_LENGTH} characters.` });
    }

    if (username && !isValidUsername(username)) {
      return res.status(400).json({ success: false, message: `username must be 3-${MAX_USERNAME_LENGTH} characters: letters, numbers, and underscores only.` });
    }

    if (email && !isValidEmail(email)) {
      return res.status(400).json({ success: false, message: `Enter a valid email address (max ${MAX_EMAIL_LENGTH} characters).` });
    }

    if (phone_number && !isValidPhoneNumber(phone_number)) {
      return res.status(400).json({ success: false, message: 'Enter a valid Ghana phone number (e.g. 0551234567).' });
    }

    if (momo_network && !isValidMomoNetwork(momo_network)) {
      return res.status(400).json({ success: false, message: 'momo_network must be one of MTN, TELECEL, AIRTELTIGO.' });
    }

    const trimmedUsername = username ? username.trim() : null;
    const trimmedEmail = email ? email.trim().toLowerCase() : null;
    const trimmedPhone = phone_number ? phone_number.trim() : null;

    if (trimmedUsername || trimmedEmail || trimmedPhone) {
      const existingUser = await db.query(
        `SELECT phone_number, username, email FROM users
         WHERE id != $1 AND (phone_number = $2 OR username = $3 OR email = $4)`,
        [userId, trimmedPhone, trimmedUsername, trimmedEmail]
      );

      if (existingUser.rows.length > 0) {
        const conflict = existingUser.rows[0];
        let message = 'That account detail is already associated with another account.';
        if (trimmedPhone && conflict.phone_number === trimmedPhone) message = 'Phone number is already associated with another account.';
        else if (trimmedUsername && conflict.username === trimmedUsername) message = 'Username is already taken.';
        else if (trimmedEmail && conflict.email === trimmedEmail) message = 'Email is already associated with another account.';
        return res.status(409).json({ success: false, message });
      }
    }

    const result = await db.query(
      `UPDATE users
       SET full_name = COALESCE($1, full_name),
           username = COALESCE($2, username),
           email = COALESCE($3, email),
           momo_network = COALESCE($4, momo_network),
           phone_number = COALESCE($5, phone_number),
           -- Changing the phone/email means the new one hasn't been proven yet — never
           -- silently keep it marked verified for a value ownership was never shown for.
           phone_verified = CASE WHEN $5::VARCHAR IS NOT NULL THEN FALSE ELSE phone_verified END,
           email_verified = CASE WHEN $3::VARCHAR IS NOT NULL THEN FALSE ELSE email_verified END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $6
       RETURNING id, full_name, username, email, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, updated_at`,
      [
        full_name ? full_name.trim() : null,
        trimmedUsername,
        trimmedEmail,
        momo_network ? momo_network.toUpperCase().trim() : null,
        trimmedPhone,
        userId
      ]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully.',
      data: result.rows[0],
    });
  } catch (error) {
    req.log.error({ err: error }, 'Update Profile Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Initiate password recovery via Arkesel SMS OTP
 * POST /api/v1/auth/forgot-password
 */
const forgotPassword = async (req, res) => {
  try {
    const { phone_number } = req.body;

    if (!phone_number) {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }

    const formattedPhone = phone_number.trim();
    const userCheck = await db.query(
      'SELECT id FROM users WHERE phone_number = $1', 
      [formattedPhone]
    );

    if (userCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Phone number not registered.' });
    }

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + OTP_VALIDITY_MS);

    await db.query(
      'UPDATE users SET reset_otp = $1, reset_otp_expires = $2 WHERE phone_number = $3',
      [otp, expiresAt, formattedPhone]
    );

    const smsMessage = `Your SieSika password reset code is: ${otp}. It expires in 15 minutes. Do not share this code with anyone.`;
    const sandboxed = await sendSms(req.log, formattedPhone, smsMessage);

    return res.status(200).json({
      success: true,
      message: 'Password reset OTP sent successfully.',
      ...(sandboxed ? { data: { sandbox_otp: otp } } : {}),
    });
  } catch (error) {
    req.log.error({ err: error }, 'Forgot Password Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Validate OTP and set new password
 * POST /api/v1/auth/reset-password
 */
const resetPassword = async (req, res) => {
  try {
    const { phone_number, otp, new_password } = req.body;

    if (!phone_number || !otp || !new_password) {
      return res.status(400).json({
        success: false,
        message: 'Phone number, OTP, and new password are required.'
      });
    }

    if (!isValidPassword(new_password)) {
      return res.status(400).json({ success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    }

    const result = await db.query(
      'SELECT id, reset_otp_expires FROM users WHERE phone_number = $1 AND reset_otp = $2',
      [phone_number.trim(), otp.trim().toUpperCase()]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid or incorrect OTP.' });
    }

    const user = result.rows[0];
    if (new Date() > new Date(user.reset_otp_expires)) {
      return res.status(400).json({ success: false, message: 'OTP has expired. Request a new one.' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(new_password, salt);

    await db.query(
      `UPDATE users
       SET password_hash = $1, reset_otp = NULL, reset_otp_expires = NULL,
           token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [hashedPassword, user.id]
    );

    return res.status(200).json({
      success: true,
      // token_version bump means any bearer token issued before this reset is now rejected —
      // if the password was compromised, so was any session token obtained with it.
      message: 'Password reset successfully. All existing sessions have been signed out — log in with your new credentials.'
    });
  } catch (error) {
    req.log.error({ err: error }, 'Reset Password Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Stateless token logout acknowledgement
 * POST /api/v1/auth/logout
 */
const logout = (req, res) => {
  return res.status(200).json({
    success: true,
    message: 'Logout acknowledged. Ensure client token is destroyed.'
  });
};

module.exports = {
  register,
  verifyRegistrationOtp,
  resendRegistrationOtp,
  verifyEmail,
  resendEmailOtp,
  login,
  getMe,
  updateMe,
  forgotPassword,
  resetPassword,
  logout
};