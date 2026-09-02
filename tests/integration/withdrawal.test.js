const request = require('supertest');
const app = require('../../api/index');
const db = require('../../config/db');
const { uniquePhone, uniqueUsername, uniqueEmail, cleanupUser, clearAuthRateLimit } = require('../helpers/testUtils');

// Only the two network-calling functions withdrawal touches are mocked. See
// tests/README.md "Paystack-calling paths".
jest.mock('../../utils/paystack', () => ({
  ...jest.requireActual('../../utils/paystack'),
  createTransferRecipient: jest.fn(),
  initiateTransfer: jest.fn(),
}));
const paystack = require('../../utils/paystack');

describe('POST /vaults/personal/withdraw(/confirm) (integration, mocked Paystack transfer)', () => {
  const phone = uniquePhone();
  const password = 'WithdrawTestPass123';
  let token;
  let vaultId;

  // Requests a withdrawal, reads the OTP straight from the DB (always written there
  // regardless of SMS_SANDBOX_MODE — same pattern as verifyRegisteredUser) and returns it,
  // so each test can drive its own confirm call.
  const requestOtp = async (amount) => {
    const res = await request(app)
      .post('/api/v1/vaults/personal/withdraw')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount });
    expect(res.status).toBe(200);
    const otpResult = await db.query(`SELECT withdrawal_otp FROM users WHERE phone_number = $1`, [phone]);
    return otpResult.rows[0].withdrawal_otp;
  };

  const setBalance = (amount) => db.query(`UPDATE vault_members SET contributed_amount = $1 WHERE vault_id = $2`, [amount, vaultId]);
  const getBalance = async () => {
    const res = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
    return Number(res.rows[0].contributed_amount);
  };

  beforeAll(async () => {
    await clearAuthRateLimit();
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Withdraw Tester', username: uniqueUsername(), email: uniqueEmail(), phone_number: phone, momo_network: 'MTN', password });
    token = reg.body.data.token;
    await db.query('UPDATE users SET is_approved = true WHERE phone_number = $1', [phone]);
    const vault = await request(app).post('/api/v1/vaults/personal').set('Authorization', `Bearer ${token}`).send({});
    vaultId = vault.body.data.id;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await setBalance(100.0);
  });

  afterAll(async () => {
    await cleanupUser(phone);
    await db.pool.end();
  });

  test('a successful transfer deducts the balance and records the gateway_transfer_code', async () => {
    const otp = await requestOtp(50);
    paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_1' } } });
    paystack.initiateTransfer.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { transfer_code: 'TRF_1', status: 'success' } } });

    const res = await request(app)
      .post('/api/v1/vaults/personal/withdraw/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp });

    expect(res.status).toBe(200);
    expect(res.body.data.net_payout).toBe(49); // 50 - GH₵1.00 flat fee
    expect(await getBalance()).toBe(50); // 100 - 50 reserved

    const tx = await db.query(`SELECT status, gateway_transfer_code FROM transactions WHERE gateway_reference = $1`, [res.body.data.reference]);
    expect(tx.rows[0]).toMatchObject({ status: 'pending', gateway_transfer_code: 'TRF_1' });
  });

  test('recipient creation failure refunds the reservation and marks the transaction failed', async () => {
    const otp = await requestOtp(30);
    paystack.createTransferRecipient.mockResolvedValueOnce({ ok: false, status: 400, data: { message: 'Invalid account number' } });

    const res = await request(app)
      .post('/api/v1/vaults/personal/withdraw/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp });

    expect(res.status).toBe(502);
    expect(paystack.initiateTransfer).not.toHaveBeenCalled();
    expect(await getBalance()).toBe(100); // fully refunded, not just left at 70

    const tx = await db.query(
      `SELECT status FROM transactions WHERE source_vault_id = $1 AND tx_type = 'momo_withdrawal' ORDER BY created_at DESC LIMIT 1`,
      [vaultId]
    );
    expect(tx.rows[0].status).toBe('failed');
  });

  test('a permanent transfer rejection refunds the reservation', async () => {
    const otp = await requestOtp(40);
    paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_2' } } });
    paystack.initiateTransfer.mockResolvedValueOnce({ ok: false, status: 400, data: { code: 'invalid_recipient', message: 'Recipient not found' } });

    const res = await request(app)
      .post('/api/v1/vaults/personal/withdraw/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp });

    expect(res.status).toBe(502);
    expect(await getBalance()).toBe(100);
  });

  test('an insufficient_balance rejection is queued (left pending, NOT refunded)', async () => {
    const otp = await requestOtp(25);
    paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_3' } } });
    paystack.initiateTransfer.mockResolvedValueOnce({ ok: false, status: 400, data: { code: 'insufficient_balance', message: 'Balance too low' } });

    const res = await request(app)
      .post('/api/v1/vaults/personal/withdraw/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp });

    expect(res.status).toBe(200);
    expect(res.body.data.queued).toBe(true);
    expect(await getBalance()).toBe(75); // still reserved, not refunded

    const tx = await db.query(`SELECT status, gateway_transfer_code FROM transactions WHERE gateway_reference = $1`, [res.body.data.reference]);
    expect(tx.rows[0]).toMatchObject({ status: 'pending', gateway_transfer_code: null });
  });

  test('a wrong OTP is rejected and the balance is untouched', async () => {
    await requestOtp(20);
    const res = await request(app)
      .post('/api/v1/vaults/personal/withdraw/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: 'WRONGCODE' });

    expect(res.status).toBe(400);
    expect(paystack.createTransferRecipient).not.toHaveBeenCalled();
    expect(await getBalance()).toBe(100);
  });

  test('a replayed OTP after a successful confirm is rejected, not a second withdrawal', async () => {
    const otp = await requestOtp(10);
    paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_4' } } });
    paystack.initiateTransfer.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { transfer_code: 'TRF_4', status: 'success' } } });

    const first = await request(app).post('/api/v1/vaults/personal/withdraw/confirm').set('Authorization', `Bearer ${token}`).send({ otp });
    expect(first.status).toBe(200);
    expect(await getBalance()).toBe(90);

    const replay = await request(app).post('/api/v1/vaults/personal/withdraw/confirm').set('Authorization', `Bearer ${token}`).send({ otp });
    expect(replay.status).toBe(400);
    expect(await getBalance()).toBe(90); // unchanged — no second withdrawal
  });
});
