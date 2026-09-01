const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../config/db');
const {
  isValidPhoneNumber,
  isValidMomoNetwork,
  isValidPassword,
  isValidFullName,
  MIN_PASSWORD_LENGTH,
  MAX_FULL_NAME_LENGTH,
} = require('../utils/validators');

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
    const { full_name, phone_number, momo_network, password } = req.body;

    if (!full_name || !phone_number || !momo_network || !password) {
      return res.status(400).json({
        success: false,
        message: 'Full name, phone number, MoMo network, and password are required.'
      });
    }

    if (!isValidFullName(full_name)) {
      return res.status(400).json({ success: false, message: `full_name must be non-empty and at most ${MAX_FULL_NAME_LENGTH} characters.` });
    }

    if (!isValidPhoneNumber(phone_number)) {
      return res.status(400).json({ success: false, message: 'Enter a valid Ghana phone number (e.g. 0551234567).' });
    }

    if (!isValidMomoNetwork(momo_network)) {
      return res.status(400).json({ success: false, message: 'momo_network must be one of MTN, VODAFONE, AIRTELTIGO.' });
    }

    if (!isValidPassword(password)) {
      return res.status(400).json({ success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    }

    const existingUser = await db.query(
      'SELECT id FROM users WHERE phone_number = $1', 
      [phone_number]
    );

    if (existingUser.rows.length > 0) {
      return res.status(409).json({ 
        success: false, 
        message: 'Phone number is already registered.' 
      });
    }

    const salt = await bcrypt.genSalt(10);
    const password_hash = await bcrypt.hash(password, salt);

    const result = await db.query(
      `INSERT INTO users (full_name, phone_number, momo_network, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, token_version, created_at`,
      [full_name.trim(), phone_number.trim(), momo_network.toUpperCase().trim(), password_hash]
    );

    const newUser = result.rows[0];
    const token = signToken(newUser);
    delete newUser.token_version; // internal only — never leak it in the response body

    return res.status(201).json({
      success: true,
      message: 'User registered successfully. Your account is pending admin approval before you can transact.',
      data: {
        user: newUser,
        token,
      },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Registration Error');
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
      `SELECT id, full_name, phone_number, momo_network, password_hash, sys_role, is_suspended, is_approved, token_version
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

    // Checked only after the password is confirmed correct — otherwise anyone who merely
    // guesses a valid phone number learns the account is suspended without proving they own it.
    if (user.is_suspended) {
      return res.status(403).json({
        success: false,
        message: 'Account suspended. Please contact platform support.'
      });
    }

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
      `SELECT id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, created_at, updated_at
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
    const { full_name, momo_network, phone_number } = req.body;
    const userId = req.user.id;

    if (!full_name && !momo_network && !phone_number) {
      return res.status(400).json({
        success: false,
        message: 'Provide at least one field to update (full_name, momo_network, or phone_number).'
      });
    }

    if (full_name && !isValidFullName(full_name)) {
      return res.status(400).json({ success: false, message: `full_name must be non-empty and at most ${MAX_FULL_NAME_LENGTH} characters.` });
    }

    if (phone_number && !isValidPhoneNumber(phone_number)) {
      return res.status(400).json({ success: false, message: 'Enter a valid Ghana phone number (e.g. 0551234567).' });
    }

    if (momo_network && !isValidMomoNetwork(momo_network)) {
      return res.status(400).json({ success: false, message: 'momo_network must be one of MTN, VODAFONE, AIRTELTIGO.' });
    }

    if (phone_number) {
      const existingUser = await db.query(
        'SELECT id FROM users WHERE phone_number = $1 AND id != $2',
        [phone_number.trim(), userId]
      );

      if (existingUser.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: 'Phone number is already associated with another account.'
        });
      }
    }

    const result = await db.query(
      `UPDATE users 
       SET full_name = COALESCE($1, full_name),
           momo_network = COALESCE($2, momo_network),
           phone_number = COALESCE($3, phone_number),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4
       RETURNING id, full_name, phone_number, momo_network, sys_role, is_suspended, is_approved, updated_at`,
      [
        full_name ? full_name.trim() : null,
        momo_network ? momo_network.toUpperCase().trim() : null,
        phone_number ? phone_number.trim() : null,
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

    // Generate a 6-character alphanumeric OTP (e.g., "7F3D9A")
    const otp = crypto.randomBytes(3).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15-minute validity window

    await db.query(
      'UPDATE users SET reset_otp = $1, reset_otp_expires = $2 WHERE phone_number = $3',
      [otp, expiresAt, formattedPhone]
    );

    const smsMessage = `Your SieSika password reset code is: ${otp}. It expires in 15 minutes. Do not share this code with anyone.`;

    // SMS_SANDBOX_MODE defaults to on so no Arkesel credits are burned until it's explicitly disabled.
    const smsSandboxMode = process.env.SMS_SANDBOX_MODE !== 'false';

    if (smsSandboxMode || !process.env.ARKESEL_API_KEY) {
      req.log.info({ phone: formattedPhone, otp }, 'SMS sandbox: OTP not sent, logged instead');
    } else {
      // Live dispatch via Arkesel SMS API v2
      try {
        const arkeselResponse = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
          method: 'POST',
          headers: {
            'api-key': process.env.ARKESEL_API_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            sender: process.env.ARKESEL_SENDER_ID || 'SieSika',
            message: smsMessage,
            recipients: [formattedPhone]
          })
        });

        const arkeselData = await arkeselResponse.json();

        if (!arkeselResponse.ok || arkeselData.status === 'error') {
          req.log.error({ err: arkeselData }, 'Arkesel SMS Gateway Error');
        }
      } catch (smsError) {
        req.log.error({ err: smsError }, 'Failed to trigger Arkesel SMS network request');
      }
    }

    return res.status(200).json({ 
      success: true, 
      message: 'Password reset OTP sent successfully.' 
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
  login,
  getMe,
  updateMe,
  forgotPassword,
  resetPassword,
  logout
};