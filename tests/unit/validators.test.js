const {
  isValidPhoneNumber,
  isValidMomoNetwork,
  isValidPassword,
  isValidAmount,
  isValidTitle,
  isValidFullName,
  isValidIdempotencyKey,
  isValidUsername,
  isValidEmail,
  isValidOtp,
  isFutureDate,
  MAX_TRANSACTION_AMOUNT,
} = require('../../utils/validators');

describe('isValidPhoneNumber', () => {
  test('accepts a 10-digit local number', () => {
    expect(isValidPhoneNumber('0551234567')).toBe(true);
  });
  test('accepts a +233 international number', () => {
    expect(isValidPhoneNumber('+233551234567')).toBe(true);
  });
  test('rejects too short', () => {
    expect(isValidPhoneNumber('055123')).toBe(false);
  });
  test('rejects missing leading 0', () => {
    expect(isValidPhoneNumber('551234567')).toBe(false);
  });
  test('rejects non-numeric characters', () => {
    expect(isValidPhoneNumber('055123456a')).toBe(false);
  });
  test('rejects non-string input', () => {
    expect(isValidPhoneNumber(551234567)).toBe(false);
    expect(isValidPhoneNumber(null)).toBe(false);
    expect(isValidPhoneNumber(undefined)).toBe(false);
  });
});

describe('isValidMomoNetwork', () => {
  test.each(['MTN', 'TELECEL', 'VODAFONE', 'AIRTELTIGO'])('accepts %s', (network) => {
    expect(isValidMomoNetwork(network)).toBe(true);
  });
  // VODAFONE stays a legacy alias for TELECEL (Vodafone Ghana rebranded to Telecel Ghana
  // in 2023) — both must keep validating for any existing data/older clients.
  test('is case-insensitive', () => {
    expect(isValidMomoNetwork('mtn')).toBe(true);
  });
  test('rejects an unsupported network', () => {
    expect(isValidMomoNetwork('BITCOIN')).toBe(false);
  });
});

describe('isValidPassword', () => {
  test('rejects exactly 7 characters', () => {
    expect(isValidPassword('1234567')).toBe(false);
  });
  test('accepts exactly 8 characters (boundary)', () => {
    expect(isValidPassword('12345678')).toBe(true);
  });
});

describe('isValidAmount', () => {
  test('accepts a normal positive amount', () => {
    expect(isValidAmount(100)).toBe(true);
  });
  test('rejects zero', () => {
    expect(isValidAmount(0)).toBe(false);
  });
  test('rejects negative', () => {
    expect(isValidAmount(-50)).toBe(false);
  });
  test('rejects NaN', () => {
    expect(isValidAmount(NaN)).toBe(false);
  });
  // Regression test: Number("Infinity") is Infinity, and the global isNaN(Infinity) is
  // false — an earlier version of this check used isNaN and let "Infinity" through as a
  // valid amount. isValidAmount must use Number.isFinite instead.
  test('rejects the string "Infinity"', () => {
    expect(isValidAmount('Infinity')).toBe(false);
  });
  test('rejects a numeric Infinity', () => {
    expect(isValidAmount(Infinity)).toBe(false);
  });
  test('accepts exactly the cap (boundary)', () => {
    expect(isValidAmount(MAX_TRANSACTION_AMOUNT)).toBe(true);
  });
  test('rejects one above the cap', () => {
    expect(isValidAmount(MAX_TRANSACTION_AMOUNT + 1)).toBe(false);
  });
  test('respects a custom max', () => {
    expect(isValidAmount(50, { max: 20 })).toBe(false);
    expect(isValidAmount(20, { max: 20 })).toBe(true);
  });
});

describe('isValidTitle', () => {
  test('accepts a normal title', () => {
    expect(isValidTitle('My Susu Vault')).toBe(true);
  });
  // Regression test: createPersonalVault originally only checked max length, not
  // non-empty, and stored "   " as "" after trim.
  test('rejects whitespace-only', () => {
    expect(isValidTitle('   ')).toBe(false);
  });
  test('rejects empty string', () => {
    expect(isValidTitle('')).toBe(false);
  });
  test('rejects over 120 characters', () => {
    expect(isValidTitle('a'.repeat(121))).toBe(false);
  });
  test('accepts exactly 120 characters (boundary)', () => {
    expect(isValidTitle('a'.repeat(120))).toBe(true);
  });
});

describe('isValidFullName', () => {
  test('accepts a normal name', () => {
    expect(isValidFullName('Ama Owusu')).toBe(true);
  });
  test('rejects whitespace-only', () => {
    expect(isValidFullName('   ')).toBe(false);
  });
  test('rejects over 100 characters', () => {
    expect(isValidFullName('a'.repeat(101))).toBe(false);
  });
});

describe('isValidIdempotencyKey', () => {
  test('accepts a normal key', () => {
    expect(isValidIdempotencyKey('dep-key-001')).toBe(true);
  });
  test('rejects empty string', () => {
    expect(isValidIdempotencyKey('')).toBe(false);
  });
  test('rejects over 100 characters', () => {
    expect(isValidIdempotencyKey('a'.repeat(101))).toBe(false);
  });
});

describe('isValidUsername', () => {
  test('accepts letters, numbers, and underscores', () => {
    expect(isValidUsername('ama_owusu_1')).toBe(true);
  });
  test('rejects under 3 characters', () => {
    expect(isValidUsername('ab')).toBe(false);
  });
  test('rejects over 30 characters', () => {
    expect(isValidUsername('a'.repeat(31))).toBe(false);
  });
  test('rejects spaces', () => {
    expect(isValidUsername('ama owusu')).toBe(false);
  });
  test('rejects special characters', () => {
    expect(isValidUsername('ama@owusu')).toBe(false);
  });
});

describe('isValidEmail', () => {
  test('accepts a normal email', () => {
    expect(isValidEmail('ama@example.com')).toBe(true);
  });
  test('rejects missing @', () => {
    expect(isValidEmail('ama.example.com')).toBe(false);
  });
  test('rejects missing domain', () => {
    expect(isValidEmail('ama@')).toBe(false);
  });
  test('rejects spaces', () => {
    expect(isValidEmail('ama owusu@example.com')).toBe(false);
  });
  test('rejects over 255 characters', () => {
    expect(isValidEmail(`${'a'.repeat(250)}@example.com`)).toBe(false);
  });
});

describe('isValidOtp', () => {
  test('accepts a 6-character hex code', () => {
    expect(isValidOtp('7F3D9A')).toBe(true);
  });
  test('is case-insensitive', () => {
    expect(isValidOtp('7f3d9a')).toBe(true);
  });
  test('rejects the wrong length', () => {
    expect(isValidOtp('7F3D9')).toBe(false);
  });
  test('rejects non-hex characters', () => {
    expect(isValidOtp('7F3G9A')).toBe(false);
  });
});

describe('isFutureDate', () => {
  test('accepts a date next year', () => {
    const nextYear = new Date();
    nextYear.setFullYear(nextYear.getFullYear() + 1);
    expect(isFutureDate(nextYear.toISOString().slice(0, 10))).toBe(true);
  });
  test('rejects today', () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(isFutureDate(today)).toBe(false);
  });
  test('rejects a past date', () => {
    expect(isFutureDate('2020-01-01')).toBe(false);
  });
  test('rejects an invalid date string', () => {
    expect(isFutureDate('not-a-date')).toBe(false);
  });
});
