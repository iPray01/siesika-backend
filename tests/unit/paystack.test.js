const crypto = require('crypto');

// verifyWebhookSignature/toProviderCode/toBankCode read process.env.PAYSTACK_SECRET_KEY
// at call time, not at module load, so setting it here (before requiring) is sufficient
// and doesn't need a fixture file.
process.env.PAYSTACK_SECRET_KEY = 'test-secret-key';

const paystack = require('../../utils/paystack');

const sign = (payload) =>
  crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(payload).digest('hex');

describe('verifyWebhookSignature', () => {
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'DEP-TEST' } });

  test('accepts a correctly signed payload', () => {
    expect(paystack.verifyWebhookSignature(payload, sign(payload))).toBe(true);
  });

  test('rejects a tampered payload', () => {
    const tampered = JSON.stringify({ event: 'charge.success', data: { reference: 'DEP-EVIL' } });
    expect(paystack.verifyWebhookSignature(tampered, sign(payload))).toBe(false);
  });

  test('rejects a garbage signature without throwing', () => {
    expect(() => paystack.verifyWebhookSignature(payload, 'not-hex-at-all')).not.toThrow();
    expect(paystack.verifyWebhookSignature(payload, 'not-hex-at-all')).toBe(false);
  });

  test('rejects a missing signature', () => {
    expect(paystack.verifyWebhookSignature(payload, undefined)).toBe(false);
  });

  test('rejects a missing body', () => {
    expect(paystack.verifyWebhookSignature(undefined, sign(payload))).toBe(false);
  });

  // Regression guard: a same-length but wrong signature must still fail. This is the
  // case crypto.timingSafeEqual actually protects (equal-length buffers compared in
  // constant time) — a plain `===` would also fail this functionally, but this test
  // exists so the constant-time comparison can't be silently swapped back to `===`
  // without every other test above still passing.
  test('rejects a same-length wrong signature', () => {
    const wrongButSameLength = sign(payload).split('').reverse().join('');
    expect(paystack.verifyWebhookSignature(payload, wrongButSameLength)).toBe(false);
  });
});

describe('MoMo provider code mapping', () => {
  // Regression test: POST /charge and POST /transferrecipient use DIFFERENT casing for
  // the same network (confirmed live against Paystack's API on 2026-09-01 — see
  // SPRINT_02_PERSONAL_SUSU_PAYMENTS.md). Using the wrong one for either endpoint fails
  // with a real Paystack error (invalid_bank_code) that was caught during manual testing.
  test.each([
    ['MTN', 'mtn', 'MTN'],
    // TELECEL is the current user-facing name (Vodafone Ghana rebranded in 2023); Paystack's
    // own gateway hasn't caught up (confirmed live 2026-09-02), so both names still map to
    // the same unchanged 'vod'/'VOD' wire codes.
    ['TELECEL', 'vod', 'VOD'],
    ['VODAFONE', 'vod', 'VOD'],
    ['AIRTELTIGO', 'atl', 'ATL'],
  ])('%s maps to charge provider "%s" and bank code "%s"', (network, chargeCode, bankCode) => {
    expect(paystack.toProviderCode(network)).toBe(chargeCode);
    expect(paystack.toBankCode(network)).toBe(bankCode);
  });

  test('is case-insensitive', () => {
    expect(paystack.toProviderCode('mtn')).toBe('mtn');
  });

  test('throws for an unsupported network', () => {
    expect(() => paystack.toProviderCode('BITCOIN')).toThrow();
    expect(() => paystack.toBankCode('BITCOIN')).toThrow();
  });
});

describe('toPesewas', () => {
  test('converts cedis to pesewas', () => {
    expect(paystack.toPesewas(100)).toBe(10000);
  });
  test('rounds to the nearest pesewa', () => {
    expect(paystack.toPesewas(19.99)).toBe(1999);
  });
});

describe('toCedis', () => {
  test('converts pesewas back to cedis — the inverse of toPesewas', () => {
    expect(paystack.toCedis(10000)).toBe(100);
    expect(paystack.toCedis(1999)).toBe(19.99);
  });
});
