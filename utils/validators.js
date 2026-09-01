// Ghana local format: 0 followed by 9 digits (e.g. 0551234567), or +233 followed by 9 digits.
const PHONE_REGEX = /^(0\d{9}|\+233\d{9})$/;

const ALLOWED_MOMO_NETWORKS = ['MTN', 'VODAFONE', 'AIRTELTIGO'];

const MIN_PASSWORD_LENGTH = 8;

const MAX_TRANSACTION_AMOUNT = 50000; // GH₵50,000 — defensive cap against fat-finger/overflow/abuse input

const isValidPhoneNumber = (phone) => typeof phone === 'string' && PHONE_REGEX.test(phone.trim());

const isValidMomoNetwork = (network) =>
  typeof network === 'string' && ALLOWED_MOMO_NETWORKS.includes(network.trim().toUpperCase());

const isValidPassword = (password) => typeof password === 'string' && password.length >= MIN_PASSWORD_LENGTH;

// Rejects NaN, Infinity, non-finite strings ("Infinity", "1e999"), negative/zero, and anything above the cap —
// Number.isFinite (unlike the global isNaN) correctly rejects Infinity, which Number("Infinity") produces.
const isValidAmount = (amount, { max = MAX_TRANSACTION_AMOUNT } = {}) => {
  const n = Number(amount);
  return Number.isFinite(n) && n > 0 && n <= max;
};

const MAX_TITLE_LENGTH = 120; // matches vaults.title VARCHAR(120)

const isValidTitle = (title, { max = MAX_TITLE_LENGTH } = {}) =>
  typeof title === 'string' && title.trim().length > 0 && title.trim().length <= max;

// Strictly a future calendar date — a savings goal maturing "today" or in the past isn't valid.
const isFutureDate = (dateString) => {
  if (typeof dateString !== 'string') return false;
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return false;
  const todayMidnight = new Date();
  todayMidnight.setHours(0, 0, 0, 0);
  return date.getTime() > todayMidnight.getTime();
};

module.exports = {
  ALLOWED_MOMO_NETWORKS,
  MIN_PASSWORD_LENGTH,
  MAX_TRANSACTION_AMOUNT,
  MAX_TITLE_LENGTH,
  isValidPhoneNumber,
  isValidMomoNetwork,
  isValidPassword,
  isValidAmount,
  isValidTitle,
  isFutureDate,
};
