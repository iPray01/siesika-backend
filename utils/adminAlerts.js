const db = require('../config/db');
const { sendEmail } = require('./email');
const { sendSms } = require('./sms');

// Notify every super_admin when the Paystack floating balance can't cover a disbursement —
// a single admin-approved personal withdrawal (adminController.approveWithdrawal) or an
// automatic batch of maturity payouts (cronController.processVaultPayouts/retryPendingPayouts).
// Both flows are meant to pay out the instant they're due — that fails silently (the
// requester just waits indefinitely) unless whoever can top up Paystack is told right away.
// `subject` is a short noun phrase describing what's blocked, e.g. "withdrawal WD-..." or
// "a batch of 3 maturity payouts".
const alertAdminsInsufficientBalance = async (logger, { neededCedis, availableCedis, subject }) => {
  const adminsResult = await db.query(`SELECT email, phone_number FROM users WHERE sys_role = 'super_admin'`);

  const availableText = availableCedis === null ? 'unknown (Paystack balance lookup failed)' : `GH₵${availableCedis.toFixed(2)}`;
  const message = `SieSika ALERT: Paystack balance too low to pay out ${subject}. Needed GH₵${neededCedis.toFixed(2)}, available ${availableText}. Top up the Paystack balance to release it.`;

  await Promise.all(
    adminsResult.rows.flatMap((admin) => [
      admin.phone_number ? sendSms(logger, admin.phone_number, message) : null,
      admin.email ? sendEmail(logger, admin.email, 'SieSika: top up Paystack balance', message) : null,
    ].filter(Boolean))
  );
};

module.exports = { alertAdminsInsufficientBalance };
