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

// Builds the one-click "Verify my email" link/button embedded in verification emails, and the
// HTML body around it. Built from the request itself (req.protocol/req.get('host')), not a new
// env var — works correctly in local dev, staging, and production without extra config, same as
// how the existing /api/v1 reference page builds its cURL host.
const buildEmailVerificationHtml = (req, email, otp) => {
  const link = `${req.protocol}://${req.get('host')}/api/v1/auth/verify-email/link?email=${encodeURIComponent(email)}&otp=${encodeURIComponent(otp)}`;
  return {
    link,
    html: `<p>Your SieSika email verification code is: <strong>${otp}</strong>. It expires in 15 minutes.</p>
<p><a href="${link}" style="display:inline-block;padding:12px 24px;background:#0a7d4b;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">Verify my email</a></p>
<p>Or enter the code above directly in the app. Do not share this code with anyone.</p>`,
  };
};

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

    // Email verification (email_otp/email_otp_expires) is deliberately NOT sent here anymore —
    // it's now triggered at first login instead (see login()), when the user is actively engaged
    // rather than mid-registration-form. A resumed registration also clears any stale email_otp
    // from a prior attempt, so login doesn't skip sending one against leftover state.
    const result = isResume
      ? await db.query(
          `UPDATE users
           SET full_name = $1, username = $2, email = $3, momo_network = $4, password_hash = $5,
               registration_otp = $6, registration_otp_expires = $7, email_otp = NULL, email_otp_expires = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $8
           RETURNING id, full_name, username, email, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, token_version, created_at`,
          [full_name.trim(), trimmedUsername, trimmedEmail, momo_network.toUpperCase().trim(), password_hash, otp, otpExpiresAt, phoneRow.id]
        )
      : await db.query(
          `INSERT INTO users (full_name, username, email, phone_number, momo_network, password_hash, phone_verified, registration_otp, registration_otp_expires)
           VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7, $8)
           RETURNING id, full_name, username, email, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, token_version, created_at`,
          [full_name.trim(), trimmedUsername, trimmedEmail, trimmedPhone, momo_network.toUpperCase().trim(), password_hash, otp, otpExpiresAt]
        );

    const newUser = result.rows[0];
    const token = signToken(newUser);
    delete newUser.token_version; // internal only — never leak it in the response body

    const smsMessage = `Your SieSika verification code is: ${otp}. It expires in 15 minutes. Do not share this code with anyone.`;
    const sandboxed = await sendSms(req.log, trimmedPhone, smsMessage);

    return res.status(isResume ? 200 : 201).json({
      success: true,
      message: isResume
        ? 'An unverified account with this phone number already existed — details updated and a new verification code sent.'
        : 'Registered. Enter the verification code sent to your phone to activate your account.',
      data: {
        user: newUser,
        token,
        // Dev-only convenience: no real SMS was sent, so the OTP is otherwise only visible in
        // server logs or the DB. Never present once SMS_SANDBOX_MODE is off.
        ...(sandboxed ? { sandbox_otp: otp } : {}),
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
    const { html: emailHtml } = buildEmailVerificationHtml(req, user.email, otp);
    const sandboxed = await sendEmail(req.log, user.email, 'Verify your SieSika email', emailMessage, emailHtml);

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
 * One-click email verification via the button in the verification email — public (no bearer
 * token), since it's opened straight from an email client, possibly on a different device than
 * the one currently logged in. Verifies via {email, otp} in the query string (mirroring the
 * public phone-verification pair's lookup-by-value pattern), then redirects a real browser to
 * the frontend's profile page rather than returning JSON.
 * GET /api/v1/auth/verify-email/link?email=...&otp=...
 */
const verifyEmailLink = async (req, res) => {
  const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const redirectTo = (verified, reason) => {
    if (!frontendUrl) {
      return res
        .status(verified ? 200 : 400)
        .send(verified ? 'Email verified. You can close this tab and return to the app.' : `Verification failed: ${reason}.`);
    }
    const query = new URLSearchParams({ email_verified: String(verified), ...(reason ? { reason } : {}) });
    return res.redirect(`${frontendUrl}/profile?${query.toString()}`);
  };

  try {
    const { email, otp } = req.query;
    if (!email || !otp || typeof email !== 'string' || typeof otp !== 'string') {
      return redirectTo(false, 'missing_or_invalid_params');
    }

    const result = await db.query(
      `SELECT id, email_otp_expires FROM users WHERE email = $1 AND email_otp = $2`,
      [email.trim().toLowerCase(), otp.trim().toUpperCase()]
    );

    if (result.rows.length === 0) {
      return redirectTo(false, 'invalid_or_already_used');
    }
    if (new Date() > new Date(result.rows[0].email_otp_expires)) {
      return redirectTo(false, 'expired');
    }

    await db.query(
      `UPDATE users SET email_verified = TRUE, email_otp = NULL, email_otp_expires = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [result.rows[0].id]
    );

    return redirectTo(true);
  } catch (error) {
    req.log.error({ err: error }, 'Verify Email Link Error');
    return redirectTo(false, 'server_error');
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
      `SELECT id, full_name, username, email, phone_number, momo_network, password_hash, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, email_otp, email_otp_expires, token_version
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

    // Email verification now happens at login, not at registration — sent here, once per
    // still-active code, rather than at the register form where many users never see it.
    // Purely informational: it never blocks this login, unlike phone_verified above.
    const emailOtpData = {};
    const existingOtpStillValid = user.email_otp && new Date() < new Date(user.email_otp_expires);
    if (user.email && !user.email_verified && !existingOtpStillValid) {
      const emailOtp = generateOtp();
      const emailOtpExpiresAt = new Date(Date.now() + OTP_VALIDITY_MS);
      await db.query(
        `UPDATE users SET email_otp = $1, email_otp_expires = $2 WHERE id = $3`,
        [emailOtp, emailOtpExpiresAt, user.id]
      );
      const emailMessage = `Your SieSika email verification code is: ${emailOtp}. It expires in 15 minutes. Do not share this code with anyone.`;
      const { html: emailHtml } = buildEmailVerificationHtml(req, user.email, emailOtp);
      const emailSandboxed = await sendEmail(req.log, user.email, 'Verify your SieSika email', emailMessage, emailHtml);
      if (emailSandboxed) emailOtpData.sandbox_email_otp = emailOtp;
    }

    const token = signToken(user);
    delete user.password_hash;
    delete user.token_version;
    delete user.email_otp;
    delete user.email_otp_expires;

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      data: {
        user,
        token,
        ...emailOtpData,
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

    const currentResult = await db.query(`SELECT phone_number, email FROM users WHERE id = $1`, [userId]);
    if (currentResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }
    const current = currentResult.rows[0];

    // A phone_number/email change does NOT apply immediately — both are the account's
    // recovery/login-identity details, so a stolen bearer token shouldn't be able to silently
    // redirect them to a value the attacker controls. Instead an OTP is sent to the NEW number
    // or address, and the change only takes effect once confirmPhoneUpdate/confirmEmailUpdate
    // proves ownership of it. full_name/username/momo_network carry no such risk and apply now.
    const phoneChanged = Boolean(trimmedPhone) && trimmedPhone !== current.phone_number;
    const emailChanged = Boolean(trimmedEmail) && trimmedEmail !== current.email;

    const pendingData = {};

    if (phoneChanged) {
      const otp = generateOtp();
      const otpExpiresAt = new Date(Date.now() + OTP_VALIDITY_MS);
      await db.query(
        `UPDATE users SET pending_phone_number = $1, phone_update_otp = $2, phone_update_otp_expires = $3 WHERE id = $4`,
        [trimmedPhone, otp, otpExpiresAt, userId]
      );
      const smsMessage = `Your SieSika phone number update code is: ${otp}. It expires in 15 minutes. Do not share this code with anyone.`;
      const sandboxed = await sendSms(req.log, trimmedPhone, smsMessage);
      pendingData.pending_phone_number = trimmedPhone;
      if (sandboxed) pendingData.sandbox_phone_update_otp = otp;
    }

    if (emailChanged) {
      const otp = generateOtp();
      const otpExpiresAt = new Date(Date.now() + OTP_VALIDITY_MS);
      await db.query(
        `UPDATE users SET pending_email = $1, email_update_otp = $2, email_update_otp_expires = $3 WHERE id = $4`,
        [trimmedEmail, otp, otpExpiresAt, userId]
      );
      const emailMessage = `Your SieSika email update code is: ${otp}. It expires in 15 minutes. Do not share this code with anyone.`;
      const sandboxed = await sendEmail(req.log, trimmedEmail, 'Confirm your new SieSika email', emailMessage);
      pendingData.pending_email = trimmedEmail;
      if (sandboxed) pendingData.sandbox_email_update_otp = otp;
    }

    const result = await db.query(
      `UPDATE users
       SET full_name = COALESCE($1, full_name),
           username = COALESCE($2, username),
           momo_network = COALESCE($3, momo_network),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4
       RETURNING id, full_name, username, email, phone_number, momo_network, sys_role, is_suspended, is_approved, is_rejected, phone_verified, email_verified, updated_at`,
      [
        full_name ? full_name.trim() : null,
        trimmedUsername,
        momo_network ? momo_network.toUpperCase().trim() : null,
        userId
      ]
    );

    const messages = ['Profile updated successfully.'];
    if (phoneChanged) messages.push(`Enter the code sent to ${trimmedPhone} at POST /users/me/confirm-phone-update to finish changing your phone number.`);
    if (emailChanged) messages.push(`Enter the code sent to ${trimmedEmail} at POST /users/me/confirm-email-update to finish changing your email.`);

    return res.status(200).json({
      success: true,
      message: messages.join(' '),
      data: { ...result.rows[0], ...pendingData },
    });
  } catch (error) {
    req.log.error({ err: error }, 'Update Profile Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Confirm a pending phone number change requested via PUT /users/me. Bearer-token protected,
 * operates on the caller's own account (mirrors verifyEmail's auth model, not the public
 * phone-verification pair used at registration, since the caller always already has a session
 * by the time a phone-update OTP exists).
 * POST /api/v1/users/me/confirm-phone-update
 */
const confirmPhoneUpdate = async (req, res) => {
  try {
    const { otp } = req.body;
    if (!otp) {
      return res.status(400).json({ success: false, message: 'OTP is required.' });
    }

    const result = await db.query(
      `SELECT pending_phone_number, phone_update_otp_expires FROM users WHERE id = $1 AND phone_update_otp = $2`,
      [req.user.id, otp.trim().toUpperCase()]
    );

    if (result.rows.length === 0 || !result.rows[0].pending_phone_number) {
      return res.status(400).json({ success: false, message: 'Invalid or incorrect code.' });
    }
    if (new Date() > new Date(result.rows[0].phone_update_otp_expires)) {
      return res.status(400).json({ success: false, message: 'Code has expired. Update your phone number again to get a new one.' });
    }

    const newPhone = result.rows[0].pending_phone_number;

    try {
      const updateResult = await db.query(
        `UPDATE users
         SET phone_number = $1, phone_verified = TRUE,
             pending_phone_number = NULL, phone_update_otp = NULL, phone_update_otp_expires = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
         RETURNING id, full_name, username, email, phone_number, momo_network, phone_verified, email_verified`,
        [newPhone, req.user.id]
      );
      return res.status(200).json({ success: true, message: 'Phone number updated and verified.', data: updateResult.rows[0] });
    } catch (err) {
      // Someone else claimed this exact phone number between the request and confirm steps.
      if (err.code === '23505') {
        return res.status(409).json({ success: false, message: 'That phone number is already associated with another account.' });
      }
      throw err;
    }
  } catch (error) {
    req.log.error({ err: error }, 'Confirm Phone Update Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

/**
 * Confirm a pending email change requested via PUT /users/me.
 * POST /api/v1/users/me/confirm-email-update
 */
const confirmEmailUpdate = async (req, res) => {
  try {
    const { otp } = req.body;
    if (!otp) {
      return res.status(400).json({ success: false, message: 'OTP is required.' });
    }

    const result = await db.query(
      `SELECT pending_email, email_update_otp_expires FROM users WHERE id = $1 AND email_update_otp = $2`,
      [req.user.id, otp.trim().toUpperCase()]
    );

    if (result.rows.length === 0 || !result.rows[0].pending_email) {
      return res.status(400).json({ success: false, message: 'Invalid or incorrect code.' });
    }
    if (new Date() > new Date(result.rows[0].email_update_otp_expires)) {
      return res.status(400).json({ success: false, message: 'Code has expired. Update your email again to get a new one.' });
    }

    const newEmail = result.rows[0].pending_email;

    try {
      const updateResult = await db.query(
        `UPDATE users
         SET email = $1, email_verified = TRUE,
             pending_email = NULL, email_update_otp = NULL, email_update_otp_expires = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
         RETURNING id, full_name, username, email, phone_number, momo_network, phone_verified, email_verified`,
        [newEmail, req.user.id]
      );
      return res.status(200).json({ success: true, message: 'Email updated and verified.', data: updateResult.rows[0] });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ success: false, message: 'That email is already associated with another account.' });
      }
      throw err;
    }
  } catch (error) {
    req.log.error({ err: error }, 'Confirm Email Update Error');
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
  verifyEmailLink,
  login,
  getMe,
  updateMe,
  confirmPhoneUpdate,
  confirmEmailUpdate,
  forgotPassword,
  resetPassword,
  logout
};