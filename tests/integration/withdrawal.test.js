const request = require('supertest');
const app = require('../../api/index');
const db = require('../../config/db');
const { uniquePhone, uniqueUsername, uniqueEmail, cleanupUser, clearAuthRateLimit } = require('../helpers/testUtils');

// Only the network-calling functions this flow touches are mocked. See
// tests/README.md "Paystack-calling paths". getBalance is new — it gates admin approval.
jest.mock('../../utils/paystack', () => ({
  ...jest.requireActual('../../utils/paystack'),
  createTransferRecipient: jest.fn(),
  initiateTransfer: jest.fn(),
  getBalance: jest.fn(),
}));
const paystack = require('../../utils/paystack');

// GH₵1,000,000 and GH₵1.00 in pesewas — comfortably above/below any amount these tests reserve.
const sufficientBalance = { ok: true, status: 200, data: { data: [{ currency: 'GHS', balance: 100000000 }] } };
const insufficientBalance = { ok: true, status: 200, data: { data: [{ currency: 'GHS', balance: 100 }] } };

describe('Personal vault withdrawal — request, confirm, and admin approval (integration, mocked Paystack)', () => {
  const phone = uniquePhone();
  const password = 'WithdrawTestPass123';
  let token;
  let userId;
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

  const confirmWithdrawal = (otp) =>
    request(app).post('/api/v1/vaults/personal/withdraw/confirm').set('Authorization', `Bearer ${token}`).send({ otp });

  // Runs the request+confirm steps and returns the resulting transaction's id + reference,
  // so approve/reject tests don't need to repeat the OTP dance inline.
  const fileWithdrawal = async (amount) => {
    const otp = await requestOtp(amount);
    const res = await confirmWithdrawal(otp);
    expect(res.status).toBe(200);
    const tx = await db.query(`SELECT id FROM transactions WHERE gateway_reference = $1`, [res.body.data.reference]);
    return { id: tx.rows[0].id, reference: res.body.data.reference };
  };

  const setBalance = (amount) => db.query(`UPDATE vault_members SET contributed_amount = $1 WHERE vault_id = $2`, [amount, vaultId]);
  const getBalance = async () => {
    const res = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
    return Number(res.rows[0].contributed_amount);
  };

  // Same bearer token throughout — verifyToken re-reads sys_role from the DB on every
  // request (middleware/auth.js), so flipping it here is enough to make later calls with
  // this same token pass requireSuperAdmin without a fresh login.
  const approve = (txId) => request(app).patch(`/api/v1/admin/withdrawals/${txId}/approve`).set('Authorization', `Bearer ${token}`);
  const reject = (txId, reason) =>
    request(app)
      .patch(`/api/v1/admin/withdrawals/${txId}/reject`)
      .set('Authorization', `Bearer ${token}`)
      .send(reason ? { reason } : {});

  beforeAll(async () => {
    await clearAuthRateLimit();
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Withdraw Tester', username: uniqueUsername(), email: uniqueEmail(), phone_number: phone, momo_network: 'MTN', password });
    token = reg.body.data.token;
    await db.query('UPDATE users SET is_approved = true WHERE phone_number = $1', [phone]);
    const userResult = await db.query('SELECT id FROM users WHERE phone_number = $1', [phone]);
    userId = userResult.rows[0].id;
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

  describe('request + confirm', () => {
    test('confirming an OTP reserves the balance and files the withdrawal for approval — no gateway call yet', async () => {
      const otp = await requestOtp(50);
      const res = await confirmWithdrawal(otp);

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('awaiting_admin_approval');
      expect(res.body.data.net_payout).toBe(49); // 50 - GH₵1.00 flat fee
      expect(paystack.createTransferRecipient).not.toHaveBeenCalled();
      expect(paystack.initiateTransfer).not.toHaveBeenCalled();
      expect(await getBalance()).toBe(50); // reserved immediately, ahead of admin review

      const tx = await db.query(`SELECT status FROM transactions WHERE gateway_reference = $1`, [res.body.data.reference]);
      expect(tx.rows[0].status).toBe('awaiting_admin_approval');
    });

    test('a wrong OTP is rejected and the balance is untouched', async () => {
      await requestOtp(20);
      const res = await confirmWithdrawal('WRONGCODE');

      expect(res.status).toBe(400);
      expect(await getBalance()).toBe(100);
    });

    test('a replayed OTP after a successful confirm is rejected, not a second withdrawal', async () => {
      const otp = await requestOtp(10);
      const first = await confirmWithdrawal(otp);
      expect(first.status).toBe(200);
      expect(await getBalance()).toBe(90);

      const replay = await confirmWithdrawal(otp);
      expect(replay.status).toBe(400);
      expect(await getBalance()).toBe(90); // unchanged — no second withdrawal
    });
  });

  describe('admin approval', () => {
    beforeAll(async () => {
      await db.query('UPDATE users SET sys_role = $1 WHERE id = $2', ['super_admin', userId]);
    });

    afterAll(async () => {
      await db.query('UPDATE users SET sys_role = $1 WHERE id = $2', ['user', userId]);
    });

    test('a sufficient Paystack balance approves instantly and pays out', async () => {
      const { id: txId } = await fileWithdrawal(50);

      paystack.getBalance.mockResolvedValueOnce(sufficientBalance);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_1' } } });
      paystack.initiateTransfer.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { transfer_code: 'TRF_1', status: 'success' } } });

      const res = await approve(txId);
      expect(res.status).toBe(200);
      expect(res.body.approved).toBe(true);

      const tx = await db.query('SELECT status, gateway_transfer_code FROM transactions WHERE id = $1', [txId]);
      expect(tx.rows[0]).toMatchObject({ status: 'pending', gateway_transfer_code: 'TRF_1' });
    });

    test('an insufficient Paystack balance leaves the request awaiting approval, untouched, and never calls the gateway further', async () => {
      const { id: txId } = await fileWithdrawal(40);

      paystack.getBalance.mockResolvedValueOnce(insufficientBalance);

      const res = await approve(txId);
      expect(res.status).toBe(200);
      expect(res.body.approved).toBe(false);
      expect(paystack.createTransferRecipient).not.toHaveBeenCalled();

      const tx = await db.query('SELECT status FROM transactions WHERE id = $1', [txId]);
      expect(tx.rows[0].status).toBe('awaiting_admin_approval'); // still retryable
      expect(await getBalance()).toBe(60); // still reserved, not refunded
    });

    test('rejecting refunds the full reservation and marks the transaction failed', async () => {
      const { id: txId } = await fileWithdrawal(30);

      const res = await reject(txId, 'Suspicious activity');
      expect(res.status).toBe(200);
      expect(await getBalance()).toBe(100); // fully refunded

      const tx = await db.query('SELECT status, failure_reason FROM transactions WHERE id = $1', [txId]);
      expect(tx.rows[0]).toMatchObject({ status: 'failed', failure_reason: 'Suspicious activity' });
    });

    test('a recipient-creation failure during approval refunds the reservation', async () => {
      const { id: txId } = await fileWithdrawal(35);

      paystack.getBalance.mockResolvedValueOnce(sufficientBalance);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: false, status: 400, data: { message: 'Invalid account number' } });

      const res = await approve(txId);
      expect(res.status).toBe(502);
      expect(paystack.initiateTransfer).not.toHaveBeenCalled();
      expect(await getBalance()).toBe(100);

      const tx = await db.query('SELECT status FROM transactions WHERE id = $1', [txId]);
      expect(tx.rows[0].status).toBe('failed');
    });

    test('an insufficient_balance transfer rejection at gateway time is queued (left pending, NOT refunded)', async () => {
      const { id: txId } = await fileWithdrawal(25);

      paystack.getBalance.mockResolvedValueOnce(sufficientBalance);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_2' } } });
      paystack.initiateTransfer.mockResolvedValueOnce({ ok: false, status: 400, data: { code: 'insufficient_balance', message: 'Balance too low' } });

      const res = await approve(txId);
      expect(res.status).toBe(200);
      expect(res.body.approved).toBe(false);
      expect(res.body.data.queued).toBe(true);

      const tx = await db.query('SELECT status, gateway_transfer_code FROM transactions WHERE id = $1', [txId]);
      expect(tx.rows[0]).toMatchObject({ status: 'pending', gateway_transfer_code: null }); // picked up by the payout-retry cron
    });

    test('approving an already-approved withdrawal is rejected, not paid out twice', async () => {
      const { id: txId } = await fileWithdrawal(20);

      paystack.getBalance.mockResolvedValue(sufficientBalance);
      paystack.createTransferRecipient.mockResolvedValue({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_3' } } });
      paystack.initiateTransfer.mockResolvedValue({ ok: true, status: 200, data: { data: { transfer_code: 'TRF_3', status: 'success' } } });

      const first = await approve(txId);
      expect(first.status).toBe(200);

      const second = await approve(txId);
      expect(second.status).toBe(400);
      expect(paystack.initiateTransfer).toHaveBeenCalledTimes(1); // second call never re-fired the transfer
    });

    test('rejecting an already-approved withdrawal is rejected, funds are not double-handled', async () => {
      const { id: txId } = await fileWithdrawal(15);

      paystack.getBalance.mockResolvedValueOnce(sufficientBalance);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_4' } } });
      paystack.initiateTransfer.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { transfer_code: 'TRF_4', status: 'success' } } });

      await approve(txId);
      const res = await reject(txId);
      expect(res.status).toBe(400);
    });

    // Regression test for a real bug: reject used to read the status, then act on it as two
    // separate steps with no atomic guard in between — so a reject racing a concurrent approve
    // (which flips status to 'pending' the instant it starts a real Paystack transfer) could
    // read the stale 'awaiting_admin_approval' value and still credit the vault, crediting the
    // same money twice (refunded internally AND genuinely paid out via Paystack). Simulates the
    // race's end state directly: a row already moved to 'pending' by a claim, regardless of how
    // it got there, must never be refundable by reject.
    test('reject never credits a transaction that is no longer awaiting_admin_approval, even mid-transfer', async () => {
      const { id: txId } = await fileWithdrawal(45);
      await db.query(`UPDATE transactions SET status = 'pending' WHERE id = $1`, [txId]);
      const balanceBefore = await getBalance();

      const res = await reject(txId);

      expect(res.status).toBe(400);
      expect(await getBalance()).toBe(balanceBefore); // no phantom refund
      const tx = await db.query('SELECT status, failure_reason FROM transactions WHERE id = $1', [txId]);
      expect(tx.rows[0]).toMatchObject({ status: 'pending', failure_reason: null }); // untouched
    });
  });
});
