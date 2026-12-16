import { AdminError, bearerFrom, readBody, requireAdminIdentity } from './_lib/admin-common.js';
import { hashIp, sendCode, verifyCode, useBackupCode, TwoStepError } from './_lib/admin-2fa.js';
import { createAdminMailer } from './_lib/admin-mail.js';
import { endSessions, issueSession, twoStepMode } from './_lib/admin-session.js';
import { adminServices } from './_lib/firebase-admin-app.js';

function maskEmail(email) {
  return email[0] + '***' + email.slice(email.lastIndexOf('@'));
}

async function processAction(req, { services, env, now, makeMailer }) {
  const { action, code } = readBody(req);
  const { auth, db } = services();
  const { uid, decoded } = await requireAdminIdentity(auth, db, bearerFrom(req));
  const session = { auth, db, uid, now };
  if (action === 'end') {
    await endSessions(session);
    return { ok: true };
  }
  if (!['send', 'verify', 'backup'].includes(action)) throw new AdminError(400, 'INVALID_ACTION', 'Invalid action.');
  if (!Number.isInteger(decoded.auth_time) || Math.floor(now() / 1000) - decoded.auth_time > 600) {
    throw new AdminError(401, 'REAUTH_REQUIRED', 'Sign in again to continue.');
  }
  if (twoStepMode(env) === 'off') {
    if (action !== 'send') throw new AdminError(409, 'NOT_REQUIRED', 'A code is not required.');
    return issueSession(session);
  }

  const secret = env.ADMIN_2FA_SECRET;
  if (!secret || secret.length < 32) throw new AdminError(503, 'NOT_CONFIGURED');
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  const challenge = { db, uid, ipHash: hashIp(secret, ip), secret, now };
  if (action !== 'send') {
    const verify = action === 'backup' ? useBackupCode : verifyCode;
    await verify({ ...challenge, code });
    return issueSession(session);
  }

  const accessKeyId = env.ADMIN_SES_ACCESS_KEY_ID;
  const secretAccessKey = env.ADMIN_SES_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new AdminError(503, 'NOT_CONFIGURED');
  const mailer = makeMailer({ region: 'eu-north-1', from: 'no-reply@qdsystems.ae', accessKeyId, secretAccessKey });
  const { expiresAt, resendAt } = await sendCode({ ...challenge, email: decoded.email, mailer });
  return { sent: true, expiresAt, resendAt, to: maskEmail(decoded.email) };
}

export function createHandler({ services = adminServices, env = process.env, now = Date.now, makeMailer = createAdminMailer } = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
    try {
      const result = await processAction(req, { services, env, now, makeMailer });
      return res.status(200).json(result);
    } catch (error) {
      if (error instanceof AdminError && error.code === 'NOT_CONFIGURED') return res.status(503).json({ code: error.code });
      if (error instanceof TwoStepError || error instanceof AdminError) {
        return res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
      }
      console.error('Admin two step failed:', error?.code || error?.name);
      return res.status(500).json({ error: 'The operation could not be completed. Please retry.', code: 'INTERNAL' });
    }
  };
}

export default createHandler();
