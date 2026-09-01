const request = require('supertest');
const app = require('../../api/index');
const db = require('../../config/db');
const { uniquePhone, uniqueUsername, uniqueEmail, cleanupUser, clearAuthRateLimit } = require('../helpers/testUtils');

// internalTransfer is the only money-moving endpoint that never calls Paystack (the
// whole operation is one atomic Postgres transaction), which makes it the cleanest place
// to test idempotency end-to-end without mocking an external gateway.
describe('Idempotency-Key on POST /transfers/internal (integration, real local Postgres)', () => {
  const phone = uniquePhone();
  const password = 'IdemTestPass123';
  let token;
  let personalVaultId;
  let groupVaultId;

  beforeAll(async () => {
    await clearAuthRateLimit();

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ full_name: 'Idem Tester', username: uniqueUsername(), email: uniqueEmail(), phone_number: phone, momo_network: 'MTN', password });
    token = reg.body.data.token;

    await db.query('UPDATE users SET is_approved = true WHERE phone_number = $1', [phone]);

    const vault = await request(app)
      .post('/api/v1/vaults/personal')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    personalVaultId = vault.body.data.id;

    // Simulate a settled deposit directly — this test is about idempotency, not the
    // deposit flow itself (which is already covered by manual Paystack test-mode runs).
    await db.query(
      `UPDATE vault_members SET contributed_amount = 200.00 WHERE vault_id = $1`,
      [personalVaultId]
    );

    const group = await request(app)
      .post('/api/v1/vaults/group')
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'Idempotency Test Group', maturity_date: '2030-01-01' });
    groupVaultId = group.body.data.id;
  });

  afterAll(async () => {
    await cleanupUser(phone);
    await db.pool.end();
  });

  test('rejects a malformed Idempotency-Key header', async () => {
    const res = await request(app)
      .post('/api/v1/transfers/internal')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'a'.repeat(101))
      .send({ group_vault_id: groupVaultId, amount: 10 });
    expect(res.status).toBe(400);
  });

  test('a transfer with a key succeeds and moves the balance', async () => {
    const res = await request(app)
      .post('/api/v1/transfers/internal')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'xfer-key-001')
      .send({ group_vault_id: groupVaultId, amount: 20 });

    expect(res.status).toBe(200);
    expect(res.body.replayed).toBeUndefined();

    const personal = await db.query('SELECT contributed_amount FROM vault_members WHERE vault_id = $1', [personalVaultId]);
    expect(Number(personal.rows[0].contributed_amount)).toBe(180);
  });

  test('retrying with the SAME key replays the result without moving balance again', async () => {
    const res = await request(app)
      .post('/api/v1/transfers/internal')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'xfer-key-001')
      .send({ group_vault_id: groupVaultId, amount: 20 });

    expect(res.status).toBe(200);
    expect(res.body.replayed).toBe(true);

    // Balance must be unchanged from after the first call, not deducted a second time.
    const personal = await db.query('SELECT contributed_amount FROM vault_members WHERE vault_id = $1', [personalVaultId]);
    expect(Number(personal.rows[0].contributed_amount)).toBe(180);
  });

  test('a DIFFERENT key for the same operation is treated as a genuinely new transfer', async () => {
    const res = await request(app)
      .post('/api/v1/transfers/internal')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'xfer-key-002')
      .send({ group_vault_id: groupVaultId, amount: 20 });

    expect(res.status).toBe(200);
    expect(res.body.replayed).toBeUndefined();

    const personal = await db.query('SELECT contributed_amount FROM vault_members WHERE vault_id = $1', [personalVaultId]);
    expect(Number(personal.rows[0].contributed_amount)).toBe(160);
  });

  test('omitting the header entirely still works (fully backward compatible)', async () => {
    const res = await request(app)
      .post('/api/v1/transfers/internal')
      .set('Authorization', `Bearer ${token}`)
      .send({ group_vault_id: groupVaultId, amount: 10 });

    expect(res.status).toBe(200);
    expect(res.body.replayed).toBeUndefined();

    const personal = await db.query('SELECT contributed_amount FROM vault_members WHERE vault_id = $1', [personalVaultId]);
    expect(Number(personal.rows[0].contributed_amount)).toBe(150);
  });

  // The app-level pre-check is only an optimization; this is the actual correctness
  // guarantee — even a genuine race between two identical-key inserts can't both land.
  test('the DB-level unique index rejects a duplicate (user_id, idempotency_key) pair directly', async () => {
    const userResult = await db.query('SELECT id FROM users WHERE phone_number = $1', [phone]);
    const userId = userResult.rows[0].id;

    await db.query(
      `INSERT INTO transactions (user_id, amount, tx_type, status, idempotency_key) VALUES ($1, 1, 'internal_transfer', 'success', 'db-level-dup-test')`,
      [userId]
    );

    await expect(
      db.query(
        `INSERT INTO transactions (user_id, amount, tx_type, status, idempotency_key) VALUES ($1, 2, 'internal_transfer', 'success', 'db-level-dup-test')`,
        [userId]
      )
    ).rejects.toMatchObject({ code: '23505', constraint: 'idx_transactions_idempotency' });
  });

  // By this point the earlier tests in this file have created 4 transactions for this
  // user — reused here rather than seeding fresh data, since GET /transactions pagination
  // needs no Paystack interaction either.
  describe('GET /transactions pagination', () => {
    test('a full, unpaginated list returns every transaction', async () => {
      const res = await request(app).get('/api/v1/transactions').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body.pagination.total).toBe(4);
      expect(res.body.data.length).toBe(4);
    });

    test('limit restricts the page size and pagination.total still reflects the full count', async () => {
      const res = await request(app)
        .get('/api/v1/transactions?limit=2')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(2);
      expect(res.body.pagination).toEqual({ total: 4, limit: 2, offset: 0 });
    });

    test('offset returns the remaining page with no overlap', async () => {
      const firstPage = await request(app)
        .get('/api/v1/transactions?limit=2&offset=0')
        .set('Authorization', `Bearer ${token}`);
      const secondPage = await request(app)
        .get('/api/v1/transactions?limit=2&offset=2')
        .set('Authorization', `Bearer ${token}`);

      expect(secondPage.body.data.length).toBe(2);
      const firstIds = firstPage.body.data.map((t) => t.id);
      const secondIds = secondPage.body.data.map((t) => t.id);
      expect(firstIds.some((id) => secondIds.includes(id))).toBe(false);
    });

    test('an out-of-range limit is clamped, not rejected', async () => {
      const res = await request(app)
        .get('/api/v1/transactions?limit=99999')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body.pagination.limit).toBe(100); // clamped to the max
    });
  });
});
