import { AdminError, bearerFrom, readBody, requireAdminIdentity } from './_lib/admin-common.js';
import { hashIp, sendCode, verifyCode, useEmergencyCode, setEmergencyCode, hasEmergencyCode, recordSecurityEvent, TwoStepError } from './_lib/admin-2fa.js';
import { createAdminMailer } from './_lib/admin-mail.js';
import { endSessions, issueSession, sessionValid, twoStepMode } from './_lib/admin-session.js';
import { adminServices } from './_lib/firebase-admin-app.js';

function maskEmail(email) {
  return email[0] + '***' + email.slice(email.lastIndexOf('@'));
}

function configuredSecret(env) {
  const secret = env.ADMIN_2FA_SECRET;
  if (!secret || secret.length < 32) throw new AdminError(503, 'NOT_CONFIGURED');
  return secret;
}

function configuredMailer(env, makeMailer) {
  const accessKeyId = env.ADMIN_SES_ACCESS_KEY_ID;
  const secretAccessKey = env.ADMIN_SES_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new AdminError(503, 'NOT_CONFIGURED');
  return makeMailer({ region: 'eu-north-1', from: 'no-reply@qdsystems.ae', accessKeyId, secretAccessKey });
}

async function notifyAdmins({ auth, db }, type, email, at, env, makeMailer) {
  const mailer = configuredMailer(env, makeMailer);
  const admins = await db.collection('platformAdmins').where('enabled', '==', true).get();
  const { users } = await auth.getUsers(admins.docs.map(doc => ({ uid: doc.id })));
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dubai', dateStyle: 'medium', timeStyle: 'medium'
  }).format(at);
  const masked = maskEmail(email);
  const used = type === 'emergency-used';
  const subject = used ? 'Emergency code used' : 'Emergency code locked';
  const arabic = used ? 'تم استخدام رمز الطوارئ للحساب' : 'تم قفل رمز الطوارئ للحساب';
  const text = `${subject} on ${masked} at ${time} Dubai time.\n\n${arabic} ${masked} في ${time} بتوقيت دبي.`;
  await Promise.all(users.filter(user => user.email).map(async user => {
    try {
      await mailer({ to: user.email, subject, text });
    } catch {
      console.error('ADMIN_ALERT_MAIL_FAILED');
    }
  }));
}

async function alertAdmins(session, type, email, env, makeMailer) {
  const at = session.now();
  await Promise.all([
    recordSecurityEvent({ ...session, type, now: () => at }).catch(() => console.error('ADMIN_EVENT_FAILED')),
    notifyAdmins(session, type, email, at, env, makeMailer).catch(() => console.error('ADMIN_ALERT_MAIL_FAILED'))
  ]);
}

async function securityStatus({ db, uid, auth }) {
  const [record, pending] = await Promise.all([
    db.doc('adminBackupCodes/' + uid).get(),
    db.collection('adminSecurityEvents').where('acknowledged', '==', false).get()
  ]);
  // Sort the two staff members' pending events locally to avoid a composite index.
  const events = pending.docs.map(doc => ({ id: doc.id, ...doc.data() }))
    .sort((a, b) => b.at - a.at).slice(0, 10);
  const emails = new Map();
  if (events.length) {
    const ids = new Set(events.map(event => event.uid));
    const { users } = await auth.getUsers([...ids].map(uid => ({ uid })));
    for (const user of users) emails.set(user.uid, user.email);
  }
  const data = record.data();
  return {
    hasEmergencyCode: hasEmergencyCode(data), locked: data?.locked === true,
    alerts: events.map(({ id, type, at, uid }) => ({ id, type, at, uid, email: emails.get(uid) || '' }))
  };
}

function documentId(value) {
  if (typeof value !== 'string' || !value || value.includes('/') || value === '.' || value === '..') {
    throw new AdminError(400, 'INVALID_ID', 'Invalid identifier.');
  }
  return value;
}

async function unlockEmergency(db, target) {
  const uid = documentId(target);
  await db.runTransaction(async tx => {
    const admin = await tx.get(db.doc('platformAdmins/' + uid));
    if (admin.data()?.enabled !== true) throw new AdminError(403, 'ADMIN_ONLY', 'An enabled administrator is required.');
    const ref = db.doc('adminBackupCodes/' + uid);
    const data = (await tx.get(ref)).data();
    if (!hasEmergencyCode(data)) throw new AdminError(409, 'EMERGENCY_NOT_SET', 'No emergency code is set.');
    tx.set(ref, { ...data, fails: 0, locked: false });
  });
}

async function processAction(req, { services, env, now, makeMailer }) {
  const body = readBody(req);
  const { action, code } = body;
  const { auth, db } = services();
  const { uid, decoded, admin } = await requireAdminIdentity(auth, db, bearerFrom(req));
  const session = { auth, db, uid, now };
  if (action === 'end') {
    await endSessions(session);
    return { ok: true };
  }
  if (['status', 'set-emergency', 'unlock-emergency', 'ack-alert'].includes(action)) {
    if (!sessionValid(decoded, admin, Math.floor(now() / 1000))) {
      throw new AdminError(401, 'TWO_STEP_REQUIRED', 'Sign in again to continue.');
    }
    if (action === 'status') return securityStatus(session);
    if (action === 'set-emergency') {
      await setEmergencyCode({ db, uid, code, secret: configuredSecret(env), now });
    } else if (action === 'unlock-emergency') {
      await unlockEmergency(db, body.uid);
    } else {
      const ref = db.doc('adminSecurityEvents/' + documentId(body.id));
      if (!(await ref.get()).exists) throw new AdminError(404, 'ALERT_NOT_FOUND', 'Alert not found.');
      await ref.update({ acknowledged: true });
    }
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

  const secret = configuredSecret(env);
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  const challenge = { db, uid, ipHash: hashIp(secret, ip), secret, now };
  if (action === 'backup') {
    try {
      await useEmergencyCode({ ...challenge, code });
    } catch (error) {
      if (error.extra?.justLocked) await alertAdmins(session, 'emergency-locked', decoded.email, env, makeMailer);
      throw error;
    }
    const result = await issueSession(session);
    await alertAdmins(session, 'emergency-used', decoded.email, env, makeMailer);
    return result;
  }
  if (action === 'verify') {
    await verifyCode({ ...challenge, code });
    return issueSession(session);
  }

  const mailer = configuredMailer(env, makeMailer);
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
      console.error('ADMIN_TWO_STEP_FAILED');
      return res.status(500).json({ error: 'The operation could not be completed. Please retry.', code: 'INTERNAL' });
    }
  };
}

export default createHandler();
