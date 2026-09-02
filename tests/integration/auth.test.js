const request = require('supertest');
const app = require('../../api/index');
const db = require('../../config/db');
const {
  uniquePhone,
  uniqueUsername,
  uniqueEmail,
  verifyRegisteredUser,
  cleanupUser,
  clearAuthRateLimit,
} = require('../helpers/testUtils');

describe('Auth flow (integration, real local Postgres)', () => {
  const phone = uniquePhone();
  // username/email/password are reassigned by the "resumes that account" test below, which
  // updates them server-side via the same phone number — every later test in this file
  // authenticates against whatever the most recent registration attempt actually set.
  let username = uniqueUsername();
  let email = uniqueEmail();
  let password = 'InitialPass123';

  // This file makes far more than 10 auth-endpoint calls (the authLimiter's cap) across
  // all its tests — clearing before every test, not just once, keeps each test's outcome
  // independent of how many auth calls preceded it.
  beforeEach(async () => {
    await clearAuthRateLimit();
  });

  afterAll(async () => {
    await cleanupUser(phone);
    await db.pool.end();
  });

  test('rejects a weak password on register', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Auth Tester', username: uniqueUsername(), email: uniqueEmail(), phone_number: uniquePhone(), momo_network: 'MTN', password: 'short' });
    expect(res.status).toBe(400);
  });

  test('rejects whitespace-only full_name', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: '   ', username: uniqueUsername(), email: uniqueEmail(), phone_number: uniquePhone(), momo_network: 'MTN', password });
    expect(res.status).toBe(400);
  });

  test('rejects an invalid username (special characters)', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Auth Tester', username: 'bad username!', email: uniqueEmail(), phone_number: uniquePhone(), momo_network: 'MTN', password });
    expect(res.status).toBe(400);
  });

  test('rejects an invalid email', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Auth Tester', username: uniqueUsername(), email: 'not-an-email', phone_number: uniquePhone(), momo_network: 'MTN', password });
    expect(res.status).toBe(400);
  });

  test('rejects registration missing username or email', async () => {
    const noUsername = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Auth Tester', email: uniqueEmail(), phone_number: uniquePhone(), momo_network: 'MTN', password });
    expect(noUsername.status).toBe(400);

    const noEmail = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Auth Tester', username: uniqueUsername(), phone_number: uniquePhone(), momo_network: 'MTN', password });
    expect(noEmail.status).toBe(400);
  });

  let token;

  test('registers a new user, unverified, and returns a token', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Auth Tester', username, email, phone_number: phone, momo_network: 'MTN', password });

    expect(res.status).toBe(201);
    expect(res.body.data.token).toBeDefined();
    expect(res.body.data.user.is_approved).toBe(false);
    expect(res.body.data.user.phone_verified).toBe(false);
    expect(res.body.data.user.username).toBe(username);
    expect(res.body.data.user.email).toBe(email);
    token = res.body.data.token;
  });

  // Regression test: a real production incident (SMS delivery silently sandboxed) left a
  // genuine user's first registration permanently unverified with no way to retry — phone,
  // username, and email were all "already registered." Since the account is still
  // unverified at this point in the suite, re-registering with the same phone must now
  // resume that account (200, same id, details updated, fresh OTP) rather than 409 —
  // see the later "once verified, a duplicate phone is still rejected" test for the case
  // this must NOT apply to.
  test('re-registering an unverified phone number resumes that account instead of rejecting it', async () => {
    const newUsername = uniqueUsername();
    const newEmail = uniqueEmail();
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Resumed Registration', username: newUsername, email: newEmail, phone_number: phone, momo_network: 'TELECEL', password: 'ResumedPass123' });

    expect(res.status).toBe(200);
    expect(res.body.data.user.phone_number).toBe(phone);
    expect(res.body.data.user.username).toBe(newUsername);
    expect(res.body.data.user.email).toBe(newEmail);
    expect(res.body.data.user.momo_network).toBe('TELECEL');
    expect(res.body.data.user.phone_verified).toBe(false);

    // The resume replaced this account's credentials/token — later tests in this file
    // authenticate with the resumed password and the fresh token it returned.
    token = res.body.data.token;
    password = 'ResumedPass123';
    username = newUsername;
    email = newEmail;
  });

  test('rejects a duplicate username', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Duplicate', username, email: uniqueEmail(), phone_number: uniquePhone(), momo_network: 'MTN', password });
    expect(res.status).toBe(409);
  });

  test('rejects a duplicate email', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Duplicate', username: uniqueUsername(), email, phone_number: uniquePhone(), momo_network: 'MTN', password });
    expect(res.status).toBe(409);
  });

  test('the issued token authenticates a protected route even before verification', async () => {
    const res = await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.phone_number).toBe(phone);
  });

  test('a protected route rejects a missing token', async () => {
    const res = await request(app).get('/api/v1/users/me');
    expect(res.status).toBe(401);
  });

  describe('registration OTP verification', () => {
    test('login is blocked before the phone is verified', async () => {
      const res = await request(app).post('/api/v1/auth/login').send({ phone_number: phone, password });
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/not verified/i);
    });

    test('verify-registration-otp rejects a wrong code', async () => {
      const res = await request(app)
        .post('/api/v1/auth/verify-registration-otp')
        .send({ phone_number: phone, otp: 'WRONG1' });
      expect(res.status).toBe(400);
    });

    test('resend-otp issues a fresh code that also verifies correctly', async () => {
      const resend = await request(app).post('/api/v1/auth/register/resend-otp').send({ phone_number: phone });
      expect(resend.status).toBe(200);

      const verify = await verifyRegisteredUser(app, phone);
      expect(verify.status).toBe(200);
    });

    test('resend-otp on an already-verified account is rejected', async () => {
      const res = await request(app).post('/api/v1/auth/register/resend-otp').send({ phone_number: phone });
      expect(res.status).toBe(400);
    });

    test('resend-otp on a nonexistent phone number 404s', async () => {
      const res = await request(app).post('/api/v1/auth/register/resend-otp').send({ phone_number: '0499000000' });
      expect(res.status).toBe(404);
    });

    test('login now succeeds after verification', async () => {
      const res = await request(app).post('/api/v1/auth/login').send({ phone_number: phone, password });
      expect(res.status).toBe(200);
      expect(res.body.data.token).toBeDefined();
      expect(res.body.data.user.phone_verified).toBe(true);
    });

    // The resume path above only applies while phone_verified is still false — once
    // verified, this must go back to a hard 409, or anyone could "resume" (and thereby
    // overwrite the credentials of) an already-verified account just by knowing its phone
    // number, without proving anything.
    test('once verified, re-registering the same phone number is rejected, not resumed', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({ full_name: 'Hijack Attempt', username: uniqueUsername(), email: uniqueEmail(), phone_number: phone, momo_network: 'MTN', password: 'HijackAttempt123' });
      expect(res.status).toBe(409);
    });
  });

  test('login with the wrong password is rejected', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ phone_number: phone, password: 'WrongPassword123' });
    expect(res.status).toBe(401);
  });

  test('login with the correct password succeeds', async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ phone_number: phone, password });
    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeDefined();
  });

  describe('password reset invalidates prior tokens (token_version)', () => {
    let preResetToken;
    let newPassword = 'BrandNewPass456';

    test('capture a token issued before reset', async () => {
      const res = await request(app).post('/api/v1/auth/login').send({ phone_number: phone, password });
      preResetToken = res.body.data.token;
      expect(preResetToken).toBeDefined();
    });

    test('the pre-reset token still works before the reset', async () => {
      const res = await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${preResetToken}`);
      expect(res.status).toBe(200);
    });

    test('reset the password using the OTP written to the DB', async () => {
      const forgot = await request(app).post('/api/v1/auth/forgot-password').send({ phone_number: phone });
      expect(forgot.status).toBe(200);

      // SMS_SANDBOX_MODE only affects delivery, not persistence — reset_otp is always
      // written to the DB, so tests read it directly instead of parsing console output.
      const otpResult = await db.query('SELECT reset_otp FROM users WHERE phone_number = $1', [phone]);
      const otp = otpResult.rows[0].reset_otp;
      expect(otp).toBeDefined();

      const reset = await request(app)
        .post('/api/v1/auth/reset-password')
        .send({ phone_number: phone, otp, new_password: newPassword });
      expect(reset.status).toBe(200);
    });

    // Regression test for the token_version fix — before it existed, a token issued
    // before a password reset remained valid for its full 7-day life afterward.
    test('the pre-reset token is now rejected', async () => {
      const res = await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${preResetToken}`);
      expect(res.status).toBe(401);
    });

    test('logging in with the new password issues a working token', async () => {
      const login = await request(app)
        .post('/api/v1/auth/login')
        .send({ phone_number: phone, password: newPassword });
      expect(login.status).toBe(200);

      const me = await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${login.body.data.token}`);
      expect(me.status).toBe(200);
    });
  });
});
