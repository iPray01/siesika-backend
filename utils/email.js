// Sends an email via Resend, respecting EMAIL_SANDBOX_MODE — the same dev-cost-safety
// pattern used for SMS (see utils/sms.js). Logs the message instead of sending while
// sandboxed, so no Resend credits/quota are burned in dev and no real inbox is spammed by
// test runs. `logger` is passed in (usually req.log) so the log line carries that request's
// correlation id. Returns `true` when sandboxed (nothing was actually sent) so callers can
// decide whether it's safe to also hand the OTP back in the API response — never when a real
// send was attempted, sandboxed or not.
const sendEmail = async (logger, email, subject, message, html) => {
  const emailSandboxMode = process.env.EMAIL_SANDBOX_MODE !== 'false';

  if (emailSandboxMode || !process.env.RESEND_API_KEY) {
    logger.info({ email, subject, message, html }, 'Email sandbox: message not sent, logged instead');
    return true;
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL || 'SieSika <onboarding@resend.dev>',
        to: [email],
        subject,
        text: message,
        // Optional HTML alternative (e.g. a "Verify my email" button) — text stays the
        // fallback for clients that don't render HTML. Omitted entirely when not passed,
        // so every existing plain-text caller is unaffected.
        ...(html ? { html } : {}),
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      logger.error({ err: data }, 'Resend Email Gateway Error');
    }
  } catch (error) {
    logger.error({ err: error }, 'Failed to trigger Resend email network request');
  }

  return false;
};

module.exports = { sendEmail };
