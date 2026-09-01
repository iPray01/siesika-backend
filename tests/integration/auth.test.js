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
  const username = uniqueUsername();
  const email = uniqueEmail();
  const password = 'InitialPass123';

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

  test('rejects a duplicate phone number', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Duplicate', username: uniqueUsername(), email: uniqueEmail(), phone_number: phone, momo_network: 'MTN', password });
    expect(res.status).toBe(409);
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
