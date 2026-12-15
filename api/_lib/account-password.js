import { setMustChangePassword } from './customer-management.js';

export class AccountPasswordError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function setOwnPassword({ auth, db, token, password, now = Date.now() }) {
  if (!token) throw new AccountPasswordError(401, 'UNAUTHENTICATED', 'Sign in is required.');
  let decoded;
  try { decoded = await auth.verifyIdToken(token, true); }
  catch { throw new AccountPasswordError(401, 'UNAUTHENTICATED', 'Your session has expired. Sign in again.'); }

  const notRequired = () => new AccountPasswordError(409, 'NOT_REQUIRED', 'This account does not need a new password.');
  if (decoded.mustChangePassword !== true) throw notRequired();
  if (!Number.isFinite(decoded.auth_time) || now / 1000 - decoded.auth_time > 600) {
    throw new AccountPasswordError(401, 'REAUTH_REQUIRED', 'Sign in again to set your new password.');
  }
  if ((await db.doc(`platformAdmins/${decoded.uid}`).get()).exists) {
    await setMustChangePassword(auth, decoded.uid, false);
    throw notRequired();
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 128 || password.trim().length < 8) {
    throw new AccountPasswordError(400, 'WEAK_PASSWORD', 'Use 8 to 128 characters.');
  }

  await auth.updateUser(decoded.uid, { password });
  await setMustChangePassword(auth, decoded.uid, false);
  await auth.revokeRefreshTokens(decoded.uid);
  return { ok: true };
}
