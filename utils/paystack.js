const crypto = require('crypto');

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

// Charge endpoint (POST /charge, mobile_money.provider) — lowercase slug, confirmed
// working against the live Paystack test API.
//
// TELECEL: Vodafone Ghana rebranded to Telecel Ghana (2023), and utils/validators.js's
// ALLOWED_MOMO_NETWORKS now accepts TELECEL as the current user-facing name (VODAFONE stays
// a legacy alias). Paystack's own API has NOT caught up to the rebrand — re-confirmed live
// against GET /bank?currency=GHS&type=mobile_money on 2026-09-02, it still returns this
// network as "Vodafone" with code VOD — so both names must map to the SAME unchanged wire
// codes below. Re-verify against that endpoint if Paystack ever adds a distinct Telecel
// entry or reports "invalid_bank_code" again.
const MOMO_CHARGE_PROVIDER_CODES = {
  MTN: 'mtn',
  TELECEL: 'vod',
  VODAFONE: 'vod',
  AIRTELTIGO: 'atl',
};

// Transfer recipient endpoint (POST /transferrecipient, bank_code) — uppercase bank code.
const MOMO_BANK_CODES = {
  MTN: 'MTN',
  TELECEL: 'VOD',
  VODAFONE: 'VOD',
  AIRTELTIGO: 'ATL',
};

const toProviderCode = (momoNetwork) => {
  const code = MOMO_CHARGE_PROVIDER_CODES[String(momoNetwork).toUpperCase()];
  if (!code) {
    throw new Error(`Unsupported MoMo network: ${momoNetwork}`);
  }
  return code;
};

const toBankCode = (momoNetwork) => {
  const code = MOMO_BANK_CODES[String(momoNetwork).toUpperCase()];
  if (!code) {
    throw new Error(`Unsupported MoMo network: ${momoNetwork}`);
  }
  return code;
};

const toPesewas = (amountCedis) => Math.round(Number(amountCedis) * 100);
const toCedis = (amountPesewas) => Number(amountPesewas) / 100;

const paystackRequest = async (path, options = {}) => {
  const response = await fetch(`${PAYSTACK_BASE_URL}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await response.json();
  return { ok: response.ok, status: response.status, data };
};

const chargeMomo = ({ email, amountCedis, phone, momoNetwork, reference }) => {
  return paystackRequest('/charge', {
    method: 'POST',
    body: JSON.stringify({
      email,
      amount: toPesewas(amountCedis),
      currency: 'GHS',
      reference,
      mobile_money: {
        phone,
        provider: toProviderCode(momoNetwork),
      },
    }),
  });
};

// Some Ghana MoMo charges come back from POST /charge with data.status === 'send_otp' instead
// of settling straight to pay_offline/success — Paystack itself (not the customer's network)
// requires the OTP it just sent be submitted back before the charge proceeds. Found live: a
// real deposit attempt got stuck here because nothing in this codebase called this endpoint.
const submitChargeOtp = ({ otp, reference }) => {
  return paystackRequest('/charge/submit_otp', {
    method: 'POST',
    body: JSON.stringify({ otp, reference }),
  });
};

const createTransferRecipient = ({ name, phone, momoNetwork }) => {
  return paystackRequest('/transferrecipient', {
    method: 'POST',
    body: JSON.stringify({
      type: 'mobile_money',
      name,
      account_number: phone,
      bank_code: toBankCode(momoNetwork),
      currency: 'GHS',
    }),
  });
};

const initiateTransfer = ({ amountCedis, recipientCode, reference, reason }) => {
  return paystackRequest('/transfer', {
    method: 'POST',
    body: JSON.stringify({
      source: 'balance',
      amount: toPesewas(amountCedis),
      recipient: recipientCode,
      reference,
      reason,
    }),
  });
};

// Live gateway lookups for admin reconciliation (Sprint 05) — independent of whether our
// own webhook ever arrived, so a stuck 'pending' transaction can be checked against what
// Paystack actually did.
const verifyChargeStatus = (reference) => paystackRequest(`/transaction/verify/${encodeURIComponent(reference)}`);
const verifyTransferStatus = (reference) => paystackRequest(`/transfer/verify/${encodeURIComponent(reference)}`);

// The merchant's own Paystack floating balance — one entry per currency the integration
// holds (a Ghana integration carries a single 'GHS' entry). Used before an admin approves a
// personal vault withdrawal, so approval never blindly submits a transfer the balance can't
// cover — see adminController.approveWithdrawal.
const getBalance = () => paystackRequest('/balance');

// transfers: [{ amountCedis, recipientCode, reference, reason }, ...]
const initiateBulkTransfer = (transfers) => {
  return paystackRequest('/transfer/bulk', {
    method: 'POST',
    body: JSON.stringify({
      currency: 'GHS',
      source: 'balance',
      transfers: transfers.map((t) => ({
        amount: toPesewas(t.amountCedis),
        recipient: t.recipientCode,
        reference: t.reference,
        reason: t.reason,
      })),
    }),
  });
};

const verifyWebhookSignature = (rawBody, signatureHeader) => {
  if (!signatureHeader || typeof signatureHeader !== 'string' || !rawBody) return false;

  const expected = crypto
    .createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
    .update(rawBody)
    .digest('hex');

  // Constant-time comparison — a plain `===` leaks how many leading bytes matched via
  // response timing, letting an attacker recover a valid signature byte-by-byte.
  // Buffers must be equal length for timingSafeEqual, so mismatched lengths fail closed.
  const expectedBuf = Buffer.from(expected, 'hex');
  const receivedBuf = Buffer.from(signatureHeader, 'hex');
  if (expectedBuf.length !== receivedBuf.length) return false;

  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
};

// Paystack's stable error code for "the merchant's Paystack Balance is too low to cover
// this transfer" — confirmed live against both /transfer and /transfer/bulk (2026-09-02),
// same shape either way. A temporary liquidity problem, not a permanently invalid transfer
// (bad recipient, invalid account, etc.), so it's handled differently: see the payout-retry
// cron in controllers/cronController.js, which targets exactly this failure instead of
// refunding it like every other transfer rejection.
const isInsufficientBalance = (gatewayResponseData) =>
  Boolean(gatewayResponseData && gatewayResponseData.code === 'insufficient_balance');

module.exports = {
  toProviderCode,
  toBankCode,
  toPesewas,
  toCedis,
  chargeMomo,
  submitChargeOtp,
  createTransferRecipient,
  initiateTransfer,
  initiateBulkTransfer,
  verifyChargeStatus,
  verifyTransferStatus,
  getBalance,
  verifyWebhookSignature,
  isInsufficientBalance,
};
