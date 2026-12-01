const nodemailer = require('nodemailer');

let transporter = null;
let transporterSignature = '';

function getTransporter() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const smtpUser = String(process.env.SMTP_USER || '').trim();
  const smtpPassword = String(process.env.SMTP_PASSWORD || '');
  const fromEmail = String(process.env.SMTP_FROM_EMAIL || smtpUser || process.env.GMAIL_USER || '').trim();
  const fromName = String(process.env.SMTP_FROM_NAME || 'CSPC Equipment Desk').trim() || 'CSPC Equipment Desk';
  let transportOptions;

  if (host) {
    const secure = String(process.env.SMTP_SECURE || '').trim().toLowerCase() === 'true';
    const port = Number(process.env.SMTP_PORT || (secure ? 465 : 587));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (Boolean(smtpUser) !== Boolean(smtpPassword)) return null;
    transportOptions = {
      host,
      port,
      secure,
      ...(smtpUser ? { auth: { user: smtpUser, pass: smtpPassword } } : {}),
    };
  } else {
    const gmailUser = String(process.env.GMAIL_USER || '').trim();
    const gmailPassword = String(process.env.GMAIL_APP_PASSWORD || '').replace(/\s/g, '');
    if (!gmailUser || !gmailPassword) return null;
    transportOptions = { service: 'gmail', auth: { user: gmailUser, pass: gmailPassword } };
  }

  if (!fromEmail) return null;
  const signature = JSON.stringify({ ...transportOptions, fromEmail, fromName });
  if (!transporter || signature !== transporterSignature) {
    transporter = nodemailer.createTransport(transportOptions);
    transporterSignature = signature;
  }
  return { transporter, from: `${fromName} <${fromEmail}>` };
}

function logDeliveryFailure(kind, email, error) {
  const production = process.env.NODE_ENV === 'production';
  const detail = production ? (error?.code || 'delivery error') : (error?.message || 'unknown delivery error');
  console.error(`Could not send ${kind} email to ${email} (${detail}).`);
}

function logLocalFallback(kind, email, description, link) {
  if (process.env.NODE_ENV === 'production') return;
  console.info(`[${kind.toUpperCase()} LOCAL TEST] To: ${email} | ${description}: ${link}`);
}

async function sendLink({ kind, email, link, description, subject, text, html }) {
  const mail = getTransporter();
  if (!mail) {
    logLocalFallback(kind, email, description, link);
    return { sent: false, fallback: true };
  }
  try {
    await mail.transporter.sendMail({ from: mail.from, to: email, subject, text, html });
    return { sent: true, fallback: false };
  } catch (error) {
    logDeliveryFailure(kind, email, error);
    logLocalFallback(kind, email, description, link);
    return { sent: false, fallback: true };
  }
}

async function sendVerificationLink(email, link) {
  return sendLink({
    kind: 'email verification',
    email,
    link,
    description: 'Verify using this link within 10 minutes',
    subject: 'Verify your CSPC Equipment Desk email',
    text: `Open this link to verify your CSPC email and create your borrower account. After verification, you will be redirected to Sign in. The link expires in 10 minutes and works once. If you did not request an account, ignore this email.\n\n${link}`,
    html: `<p>Open the button below to verify your CSPC email and create your borrower account. After verification, you will be redirected to Sign in automatically.</p><p><a href="${link}" style="display:inline-block;padding:12px 20px;background:#000000 !important;color:#FFFFFF !important;text-decoration:none;border-radius:6px;text-align:center">Verify my email</a></p><p>This link expires in 10 minutes and can be used only once. If you did not request an account, ignore this email.</p><p>If the button does not work, copy and paste this address into your browser:</p><p><a href="${link}">${link}</a></p>`,
  });
}

async function sendPasswordResetLink(email, link) {
  return sendLink({
    kind: 'password reset',
    email,
    link,
    description: 'Reset using this link within 20 minutes',
    subject: 'Reset your CSPC Equipment Desk password',
    text: `Open this link to choose a new password. The link expires in 20 minutes and works once. If you did not request a password reset, ignore this email.\n\n${link}`,
    html: `<p>We received a request to reset your CSPC Equipment Desk password.</p><p><a href="${link}" style="display:inline-block;padding:12px 20px;background:#000000;color:#ffffff;text-decoration:none;border-radius:6px">Reset my password</a></p><p>This link expires in 20 minutes and can be used only once. If you did not request this, ignore this email.</p><p>If the button does not work, copy and paste this address into your browser:</p><p><a href="${link}">${link}</a></p>`,
  });
}

async function sendAdminPasswordResetLink(email, link, targetEmail) {
  const result = await sendLink({
    kind: 'admin password reset authorization',
    email,
    link,
    description: `Authorize reset for ${targetEmail} using this link within 20 minutes`,
    subject: 'Authorize a department-admin password reset',
    text: `A system administrator requested a password reset for ${targetEmail}. Open this one-time link within 20 minutes to authorize the reset and choose a new password. If you did not request this, ignore this email.\n\n${link}`,
    html: `<p>A system administrator requested a password reset for <strong>${targetEmail}</strong>.</p><p><a href="${link}" style="display:inline-block;padding:12px 20px;background:#146c5b;color:#fff;text-decoration:none;border-radius:999px">Authorize password reset</a></p><p>This link expires in 20 minutes and can be used only once. If you did not request this, ignore this email.</p><p>If the button does not work, copy and paste this address into your browser:</p><p><a href="${link}">${link}</a></p>`,
  });
  return result;
}

module.exports = { sendVerificationLink, sendPasswordResetLink, sendAdminPasswordResetLink };
