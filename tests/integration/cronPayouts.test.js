const request = require('supertest');
const app = require('../../api/index');
const db = require('../../config/db');
const { uniquePhone, uniqueUsername, uniqueEmail, cleanupUser, clearAuthRateLimit } = require('../helpers/testUtils');

// Only the network-calling functions the cron paths touch are mocked. See
// tests/README.md "Paystack-calling paths". getBalance is new — it gates the proactive
// balance check both cron endpoints now run before dispersing/retrying real money.
jest.mock('../../utils/paystack', () => ({
  ...jest.requireActual('../../utils/paystack'),
  createTransferRecipient: jest.fn(),
  initiateTransfer: jest.fn(),
  initiateBulkTransfer: jest.fn(),
  verifyChargeStatus: jest.fn(),
  getBalance: jest.fn(),
}));
const paystack = require('../../utils/paystack');

const CRON_SECRET = process.env.CRON_SECRET;

// GH₵1,000,000 and GH₵1.00 in pesewas — a default sufficient balance so every pre-existing
// test below (none of which care about the balance check itself) keeps passing unchanged.
// jest.clearAllMocks() in beforeEach clears call history, not this implementation.
const sufficientBalance = { ok: true, status: 200, data: { data: [{ currency: 'GHS', balance: 100000000 }] } };
const insufficientBalance = { ok: true, status: 200, data: { data: [{ currency: 'GHS', balance: 100 }] } };

describe('GET /cron/vault-payouts and /cron/retry-payouts (integration, mocked Paystack transfer)', () => {
  const phone = uniquePhone();
  const password = 'CronTestPass123';
  let token;
  let userId;

  // createGroup rejects a non-future maturity_date, so a matured vault is created via the
  // real API (tomorrow) then pushed into the past directly via SQL — same "seed state
  // no endpoint can produce" pattern the idempotency test uses for vault balances.
  const createMaturedGroupVault = async (balance) => {
    const group = await request(app)
      .post('/api/v1/vaults/group')
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'Cron Test Group', maturity_date: '2099-01-01' });
    const vaultId = group.body.data.id;
    await db.query(`UPDATE vaults SET maturity_date = CURRENT_DATE - INTERVAL '1 day' WHERE id = $1`, [vaultId]);
    await db.query(`UPDATE vault_members SET contributed_amount = $1 WHERE vault_id = $2`, [balance, vaultId]);
    return vaultId;
  };

  beforeAll(async () => {
    await clearAuthRateLimit();
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Cron Tester', username: uniqueUsername(), email: uniqueEmail(), phone_number: phone, momo_network: 'MTN', password });
    token = reg.body.data.token;
    await db.query('UPDATE users SET is_approved = true WHERE phone_number = $1', [phone]);
    const userResult = await db.query('SELECT id FROM users WHERE phone_number = $1', [phone]);
    userId = userResult.rows[0].id;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    paystack.getBalance.mockResolvedValue(sufficientBalance);
  });

  afterAll(async () => {
    await cleanupUser(phone);
    await db.pool.end();
  });

  test('rejects a request with no/invalid cron secret', async () => {
    const res = await request(app).get('/api/v1/cron/vault-payouts');
    expect(res.status).toBe(401);
  });

  describe('GET /cron/vault-payouts', () => {
    test('a matured vault is paid out: balance reserved, recipient created, bulk transfer recorded', async () => {
      const vaultId = await createMaturedGroupVault(51); // > GH₵1.00 fee, so it's eligible

      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_CRON_1' } } });
      paystack.initiateBulkTransfer.mockImplementationOnce((transfers) =>
        Promise.resolve({
          ok: true,
          status: 200,
          data: { data: transfers.map((t) => ({ reference: t.reference, transfer_code: 'BULK_TRF_1', status: 'success' })) },
        })
      );

      const res = await request(app).get('/api/v1/cron/vault-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);

      expect(res.status).toBe(200);
      expect(res.body.data.queued).toBe(1);
      expect(res.body.data.bulk_transferred).toBe(1);

      const member = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
      expect(Number(member.rows[0].contributed_amount)).toBe(0); // full balance reserved

      const tx = await db.query(
        `SELECT status, amount, gateway_fee, gateway_transfer_code FROM transactions WHERE source_vault_id = $1 AND tx_type = 'final_payout'`,
        [vaultId]
      );
      expect(tx.rows[0]).toMatchObject({ status: 'pending', amount: '51.00', gateway_fee: '1.00', gateway_transfer_code: 'BULK_TRF_1' });

      // bulkTransfers is sent net of the flat fee.
      expect(paystack.initiateBulkTransfer).toHaveBeenCalledWith([
        expect.objectContaining({ amountCedis: 50, recipientCode: 'RCP_CRON_1' }),
      ]);
    });

    test('a second run does not re-queue a vault that already has a final_payout transaction', async () => {
      const res = await request(app).get('/api/v1/cron/vault-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
      expect(res.status).toBe(200);
      expect(res.body.data.queued).toBe(0);
      expect(paystack.initiateBulkTransfer).not.toHaveBeenCalled();
    });

    test('bulk insufficient_balance leaves every reservation pending (not refunded)', async () => {
      const vaultId = await createMaturedGroupVault(21);

      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_CRON_2' } } });
      paystack.initiateBulkTransfer.mockResolvedValueOnce({ ok: false, status: 400, data: { code: 'insufficient_balance', message: 'Balance too low' } });

      const res = await request(app).get('/api/v1/cron/vault-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);

      expect(res.status).toBe(200);
      expect(res.body.data.bulk_queued_pending_retry).toBe(1);

      const member = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
      expect(Number(member.rows[0].contributed_amount)).toBe(0); // still reserved, not refunded

      const tx = await db.query(
        `SELECT status, gateway_transfer_code FROM transactions WHERE source_vault_id = $1 AND tx_type = 'final_payout'`,
        [vaultId]
      );
      expect(tx.rows[0]).toMatchObject({ status: 'pending', gateway_transfer_code: null });
    });

    test('a permanent bulk rejection refunds every reservation in the batch', async () => {
      const vaultId = await createMaturedGroupVault(15);

      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_CRON_3' } } });
      paystack.initiateBulkTransfer.mockResolvedValueOnce({ ok: false, status: 400, data: { message: 'Batch rejected' } });

      const res = await request(app).get('/api/v1/cron/vault-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
      expect(res.status).toBe(502);

      const member = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
      expect(Number(member.rows[0].contributed_amount)).toBe(15); // refunded back

      const tx = await db.query(
        `SELECT status FROM transactions WHERE source_vault_id = $1 AND tx_type = 'final_payout'`,
        [vaultId]
      );
      expect(tx.rows[0].status).toBe('failed');
    });

    test('a recipient-creation failure refunds just that beneficiary and excludes them from the bulk call', async () => {
      const vaultId = await createMaturedGroupVault(12);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: false, status: 400, data: { message: 'Bad recipient' } });

      const res = await request(app).get('/api/v1/cron/vault-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);

      expect(res.status).toBe(502); // no payouts queued — every recipient registration failed
      expect(paystack.initiateBulkTransfer).not.toHaveBeenCalled();

      const member = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
      expect(Number(member.rows[0].contributed_amount)).toBe(12);
    });

    // The payout stays fully automatic — no admin approval — but a KNOWN-empty float is now
    // caught before ever calling the gateway, not just reactively after a rejection.
    test('a known-insufficient Paystack balance skips the bulk call entirely and leaves the reservation queued', async () => {
      const vaultId = await createMaturedGroupVault(18);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_CRON_4' } } });
      paystack.getBalance.mockResolvedValueOnce(insufficientBalance);

      const res = await request(app).get('/api/v1/cron/vault-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);

      expect(res.status).toBe(200);
      expect(res.body.data.bulk_queued_pending_retry).toBe(1);
      expect(paystack.initiateBulkTransfer).not.toHaveBeenCalled(); // never even attempted

      const member = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
      expect(Number(member.rows[0].contributed_amount)).toBe(0); // still reserved, not refunded

      const tx = await db.query(
        `SELECT status, gateway_transfer_code FROM transactions WHERE source_vault_id = $1 AND tx_type = 'final_payout'`,
        [vaultId]
      );
      expect(tx.rows[0]).toMatchObject({ status: 'pending', gateway_transfer_code: null }); // picked up by the retry cron
    });
  });

  describe('GET /cron/retry-payouts', () => {
    // retryPendingPayouts retries EVERY pending/transfer-code-null transaction for EVERY
    // user, not just the one this describe block seeds — the "bulk insufficient_balance"
    // test above deliberately leaves exactly that behind. Clear it first so each test's
    // mocked single call lines up with its own seeded row, not a leftover one.
    beforeAll(async () => {
      await db.query(`DELETE FROM transactions WHERE user_id = $1 AND status = 'pending' AND gateway_transfer_code IS NULL`, [userId]);
    });

    // Seeds a pending momo_deposit already older than the 10-minute staleness threshold
    // reconcileStaleDeposits checks (see cronController.js) — backdating created_at directly
    // via SQL, since no endpoint can produce an already-old pending transaction.
    const seedStaleDeposit = async (amount) => {
      const vault = await request(app).post('/api/v1/vaults/personal').set('Authorization', `Bearer ${token}`).send({});
      const vaultId = vault.body.data.id;
      const reference = `DEP-RECONCILE-${Date.now()}-${Math.random()}`;
      await db.query(
        `INSERT INTO transactions (user_id, destination_vault_id, amount, gateway_fee, tx_type, status, gateway_reference, created_at)
         VALUES ($1, $2, $3, 0, 'momo_deposit', 'pending', $4, NOW() - INTERVAL '15 minutes')`,
        [userId, vaultId, amount, reference]
      );
      return { vaultId, reference };
    };

    // Seeds a transaction row directly — this endpoint retries whatever is already
    // status='pending' AND gateway_transfer_code IS NULL, regardless of how it got there.
    const seedPendingPayout = async (amount) => {
      const vault = await request(app).post('/api/v1/vaults/personal').set('Authorization', `Bearer ${token}`).send({});
      const vaultId = vault.body.data.id;
      const reference = `WD-RETRY-${Date.now()}-${Math.random()}`;
      await db.query(
        `INSERT INTO transactions (user_id, source_vault_id, amount, gateway_fee, tx_type, status, gateway_reference)
         VALUES ($1, $2, $3, 1.00, 'momo_withdrawal', 'pending', $4)`,
        [userId, vaultId, amount, reference]
      );
      return { vaultId, reference };
    };

    afterEach(async () => {
      // createPersonalVault enforces one-per-user, so each retry test's throwaway vault
      // must be cleaned up before the next one creates its own.
      await db.query(`DELETE FROM transactions WHERE user_id = $1`, [userId]);
      await db.query(`DELETE FROM vault_members WHERE user_id = $1`, [userId]);
      await db.query(`DELETE FROM vaults WHERE created_by = $1 AND v_type = 'personal'`, [userId]);
    });

    test('a retried transfer that now succeeds is stamped with gateway_transfer_code', async () => {
      const { reference } = await seedPendingPayout(10);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_RETRY_1' } } });
      paystack.initiateTransfer.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { transfer_code: 'TRF_RETRY_1' } } });

      const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
      expect(res.status).toBe(200);
      expect(res.body.data.succeeded).toBe(1);

      const tx = await db.query(`SELECT status, gateway_transfer_code FROM transactions WHERE gateway_reference = $1`, [reference]);
      expect(tx.rows[0]).toMatchObject({ status: 'pending', gateway_transfer_code: 'TRF_RETRY_1' });
    });

    test('a transfer still insufficient_balance is left untouched for the next run', async () => {
      const { reference } = await seedPendingPayout(11);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_RETRY_2' } } });
      paystack.initiateTransfer.mockResolvedValueOnce({ ok: false, status: 400, data: { code: 'insufficient_balance' } });

      const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
      expect(res.status).toBe(200);
      expect(res.body.data.still_insufficient_balance).toBe(1);

      const tx = await db.query(`SELECT status, gateway_transfer_code FROM transactions WHERE gateway_reference = $1`, [reference]);
      expect(tx.rows[0]).toMatchObject({ status: 'pending', gateway_transfer_code: null });
    });

    test('a now-permanent rejection refunds the source vault', async () => {
      const { vaultId, reference } = await seedPendingPayout(13);
      paystack.createTransferRecipient.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { recipient_code: 'RCP_RETRY_3' } } });
      paystack.initiateTransfer.mockResolvedValueOnce({ ok: false, status: 400, data: { message: 'Recipient blacklisted' } });

      const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
      expect(res.status).toBe(200);
      expect(res.body.data.refunded).toBe(1);

      const tx = await db.query(`SELECT status FROM transactions WHERE gateway_reference = $1`, [reference]);
      expect(tx.rows[0].status).toBe('failed');

      const member = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
      expect(Number(member.rows[0].contributed_amount)).toBe(13); // refunded back
    });

    test('with nothing pending, reports zero retried', async () => {
      const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
      expect(res.status).toBe(200);
      expect(res.body.data.retried).toBe(0);
    });

    describe('stale deposit reconciliation (the webhook-delivery blind spot)', () => {
      test('a stale deposit Paystack confirms succeeded is settled and credits the vault', async () => {
        const { vaultId, reference } = await seedStaleDeposit(25);
        paystack.verifyChargeStatus.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { status: 'success' } } });

        const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
        expect(res.status).toBe(200);
        expect(paystack.verifyChargeStatus).toHaveBeenCalledWith(reference);

        const tx = await db.query(`SELECT status FROM transactions WHERE gateway_reference = $1`, [reference]);
        expect(tx.rows[0].status).toBe('success');

        const member = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
        expect(Number(member.rows[0].contributed_amount)).toBe(25);
      });

      test('a stale deposit Paystack confirms failed is settled failed, without crediting the vault', async () => {
        const { vaultId, reference } = await seedStaleDeposit(30);
        paystack.verifyChargeStatus.mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { data: { status: 'failed', gateway_response: 'Declined by issuer' } },
        });

        const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
        expect(res.status).toBe(200);

        const tx = await db.query(`SELECT status, failure_reason FROM transactions WHERE gateway_reference = $1`, [reference]);
        expect(tx.rows[0]).toMatchObject({ status: 'failed', failure_reason: 'Declined by issuer' });

        const member = await db.query(`SELECT contributed_amount FROM vault_members WHERE vault_id = $1`, [vaultId]);
        expect(Number(member.rows[0].contributed_amount)).toBe(0);
      });

      test('a stale deposit still pending at Paystack too is left untouched for the next run', async () => {
        const { reference } = await seedStaleDeposit(5);
        paystack.verifyChargeStatus.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { status: 'pending' } } });

        const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
        expect(res.status).toBe(200);

        const tx = await db.query(`SELECT status FROM transactions WHERE gateway_reference = $1`, [reference]);
        expect(tx.rows[0].status).toBe('pending');
      });

      test('a failed Paystack lookup itself leaves the deposit untouched, not crashing the cron', async () => {
        const { reference } = await seedStaleDeposit(6);
        paystack.verifyChargeStatus.mockResolvedValueOnce({ ok: false, status: 404, data: { message: 'Transaction reference not found' } });

        const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
        expect(res.status).toBe(200);

        const tx = await db.query(`SELECT status FROM transactions WHERE gateway_reference = $1`, [reference]);
        expect(tx.rows[0].status).toBe('pending');
      });

      test('a fresh (not yet stale) pending deposit is left alone by this run', async () => {
        const vault = await request(app).post('/api/v1/vaults/personal').set('Authorization', `Bearer ${token}`).send({});
        const vaultId = vault.body.data.id;
        const reference = `DEP-FRESH-${Date.now()}`;
        await db.query(
          `INSERT INTO transactions (user_id, destination_vault_id, amount, gateway_fee, tx_type, status, gateway_reference)
           VALUES ($1, $2, 8, 0, 'momo_deposit', 'pending', $3)`,
          [userId, vaultId, reference]
        );

        const res = await request(app).get('/api/v1/cron/retry-payouts').set('Authorization', `Bearer ${CRON_SECRET}`);
        expect(res.status).toBe(200);

        const tx = await db.query(`SELECT status FROM transactions WHERE gateway_reference = $1`, [reference]);
        expect(tx.rows[0].status).toBe('pending');
      });
    });
  });
});
