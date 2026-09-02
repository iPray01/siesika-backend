const crypto = require('crypto');
const request = require('supertest');
const app = require('../../api/index');
const db = require('../../config/db');
const { uniquePhone, uniqueUsername, uniqueEmail, cleanupUser, clearAuthRateLimit } = require('../helpers/testUtils');

// Only the network-calling functions are mocked — toPesewas, toProviderCode, and
// verifyWebhookSignature (used further down for real HMAC checking) stay real. See
// tests/README.md "Paystack-calling paths".
jest.mock('../../utils/paystack', () => ({
  ...jest.requireActual('../../utils/paystack'),
  chargeMomo: jest.fn(),
}));
const paystack = require('../../utils/paystack');

describe('POST /payments/deposit/initialize (integration, mocked Paystack charge)', () => {
  const phone = uniquePhone();
  const password = 'DepositTestPass123';
  let token;

  beforeAll(async () => {
    await clearAuthRateLimit();
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Deposit Tester', username: uniqueUsername(), email: uniqueEmail(), phone_number: phone, momo_network: 'MTN', password });
    token = reg.body.data.token;
    await db.query('UPDATE users SET is_approved = true WHERE phone_number = $1', [phone]);
    await request(app).post('/api/v1/vaults/personal').set('Authorization', `Bearer ${token}`).send({});
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await cleanupUser(phone);
    await db.pool.end();
  });

  test('a successful gateway charge records a pending transaction with the correct 1.95% fee', async () => {
    paystack.chargeMomo.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: { status: 'send_otp', display_text: 'Approve the prompt on your phone' } },
    });

    const res = await request(app)
      .post('/api/v1/payments/deposit/initialize')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 50 });

    expect(res.status).toBe(200);
    expect(res.body.data.reference).toMatch(/^DEP-/);
    expect(res.body.data.gateway_fee).toBe(0.98); // round2(50 * 0.0195)
    expect(res.body.data.total_charged).toBe(50.98);
    expect(res.body.data.display_text).toBe('Approve the prompt on your phone');

    // chargeMomo is charged the fee-inclusive total, not the bare requested amount.
    expect(paystack.chargeMomo).toHaveBeenCalledWith(
      expect.objectContaining({ amountCedis: 50.98, momoNetwork: 'MTN' })
    );

    const tx = await db.query(
      `SELECT status, amount, gateway_fee, tx_type FROM transactions WHERE gateway_reference = $1`,
      [res.body.data.reference]
    );
    expect(tx.rows[0]).toMatchObject({ status: 'pending', tx_type: 'momo_deposit', amount: '50.00', gateway_fee: '0.98' });
  });

  test('a gateway-rejected charge returns 502 with the gateway detail and records no transaction', async () => {
    paystack.chargeMomo.mockResolvedValueOnce({
      ok: false,
      status: 400,
      data: { message: 'Invalid MoMo account details' },
    });

    const before = await db.query(`SELECT COUNT(*) FROM transactions WHERE user_id = (SELECT id FROM users WHERE phone_number = $1)`, [phone]);

    const res = await request(app)
      .post('/api/v1/payments/deposit/initialize')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 30 });

    expect(res.status).toBe(502);
    expect(res.body.gateway.message).toBe('Invalid MoMo account details');

    const after = await db.query(`SELECT COUNT(*) FROM transactions WHERE user_id = (SELECT id FROM users WHERE phone_number = $1)`, [phone]);
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });

  describe('POST /webhooks/paystack settlement (real signature verification, mocked charge)', () => {
    let reference;

    beforeEach(async () => {
      paystack.chargeMomo.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { status: 'send_otp' } } });
      const res = await request(app)
        .post('/api/v1/payments/deposit/initialize')
        .set('Authorization', `Bearer ${token}`)
        .send({ amount: 20 });
      reference = res.body.data.reference;
    });

    const signedWebhookRequest = (payload) => {
      const rawBody = JSON.stringify(payload);
      const signature = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(rawBody).digest('hex');
      return request(app)
        .post('/api/v1/webhooks/paystack')
        .set('Content-Type', 'application/json')
        .set('x-paystack-signature', signature)
        .send(rawBody);
    };

    test('charge.success credits the vault and flips the transaction to success', async () => {
      const vaultBefore = await db.query(
        `SELECT vm.contributed_amount FROM vault_members vm JOIN users u ON u.id = vm.user_id WHERE u.phone_number = $1`,
        [phone]
      );

      const res = await signedWebhookRequest({ event: 'charge.success', data: { reference } });
      expect(res.status).toBe(200);
      expect(res.body.received).toBe(true);

      const tx = await db.query(`SELECT status FROM transactions WHERE gateway_reference = $1`, [reference]);
      expect(tx.rows[0].status).toBe('success');

      const vaultAfter = await db.query(
        `SELECT vm.contributed_amount FROM vault_members vm JOIN users u ON u.id = vm.user_id WHERE u.phone_number = $1`,
        [phone]
      );
      expect(Number(vaultAfter.rows[0].contributed_amount)).toBe(Number(vaultBefore.rows[0].contributed_amount) + 20);
    });

    test('an invalid signature is rejected and settles nothing', async () => {
      const res = await request(app)
        .post('/api/v1/webhooks/paystack')
        .set('Content-Type', 'application/json')
        .set('x-paystack-signature', 'not-a-real-signature')
        .send(JSON.stringify({ event: 'charge.success', data: { reference } }));

      expect(res.status).toBe(401);
      const tx = await db.query(`SELECT status FROM transactions WHERE gateway_reference = $1`, [reference]);
      expect(tx.rows[0].status).toBe('pending');
    });

    test('a replayed charge.success webhook is a no-op (idempotent settlement)', async () => {
      const vaultBefore = await db.query(
        `SELECT vm.contributed_amount FROM vault_members vm JOIN users u ON u.id = vm.user_id WHERE u.phone_number = $1`,
        [phone]
      );

      await signedWebhookRequest({ event: 'charge.success', data: { reference } });
      const res = await signedWebhookRequest({ event: 'charge.success', data: { reference } });
      expect(res.status).toBe(200);

      const vaultAfter = await db.query(
        `SELECT vm.contributed_amount FROM vault_members vm JOIN users u ON u.id = vm.user_id WHERE u.phone_number = $1`,
        [phone]
      );
      // Credited exactly once, not twice.
      expect(Number(vaultAfter.rows[0].contributed_amount)).toBe(Number(vaultBefore.rows[0].contributed_amount) + 20);
    });

    test('charge.failed marks the transaction failed without crediting the vault', async () => {
      const vaultBefore = await db.query(
        `SELECT vm.contributed_amount FROM vault_members vm JOIN users u ON u.id = vm.user_id WHERE u.phone_number = $1`,
        [phone]
      );

      const res = await signedWebhookRequest({ event: 'charge.failed', data: { reference, gateway_response: 'Declined by user' } });
      expect(res.status).toBe(200);

      const tx = await db.query(`SELECT status, failure_reason FROM transactions WHERE gateway_reference = $1`, [reference]);
      expect(tx.rows[0]).toMatchObject({ status: 'failed', failure_reason: 'Declined by user' });

      const vaultAfter = await db.query(
        `SELECT vm.contributed_amount FROM vault_members vm JOIN users u ON u.id = vm.user_id WHERE u.phone_number = $1`,
        [phone]
      );
      expect(Number(vaultAfter.rows[0].contributed_amount)).toBe(Number(vaultBefore.rows[0].contributed_amount));
    });
  });
});
