// Sends an SMS via Arkesel v2, respecting SMS_SANDBOX_MODE — the same dev-cost-safety
// pattern used everywhere an OTP is dispatched (forgot-password, registration). Logs the
// message instead of sending while sandboxed, so no Arkesel credits are burned in dev.
// `logger` is passed in (usually req.log) so the log line carries that request's correlation id.
// Returns `true` when sandboxed (nothing was actually sent) so callers can decide whether
// it's safe to also hand the OTP back in the API response — never when a real send was
// attempted, sandboxed or not.
const sendSms = async (logger, phone, message) => {
  const smsSandboxMode = process.env.SMS_SANDBOX_MODE !== 'false';

  if (smsSandboxMode || !process.env.ARKESEL_API_KEY) {
    logger.info({ phone, message }, 'SMS sandbox: message not sent, logged instead');
    return true;
  }

  try {
    const response = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
      method: 'POST',
      headers: {
        'api-key': process.env.ARKESEL_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sender: process.env.ARKESEL_SENDER_ID || 'SieSika',
        message,
        recipients: [phone],
      }),
    });

    const data = await response.json();
    if (!response.ok || data.status === 'error') {
      logger.error({ err: data }, 'Arkesel SMS Gateway Error');
    }
  } catch (error) {
    logger.error({ err: error }, 'Failed to trigger Arkesel SMS network request');
  }

  return false;
};

module.exports = { sendSms };
