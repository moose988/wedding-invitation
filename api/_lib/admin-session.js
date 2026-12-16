import { randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';

const SESSION_MS = 8 * 3600 * 1000;

export function twoStepMode(env = process.env) {
  return env.ADMIN_2FA_MODE === 'off' ? 'off' : 'required';
}

// The caller has checked the enabled admin document with requireAdminIdentity.
export async function issueSession({ auth, db, uid, now = Date.now }) {
  const claims = { admin2faSid: randomUUID(), admin2faUntil: Math.floor((now() + SESSION_MS) / 1000) };
  await db.doc('platformAdmins/' + uid).update(claims);
  return { customToken: await auth.createCustomToken(uid, claims) };
}

export function sessionValid(decoded, adminData, nowSec) {
  const { admin2faSid: sid, admin2faUntil: until } = decoded;
  return typeof sid === 'string' && sid.length > 0 && sid === adminData.admin2faSid &&
    Number.isInteger(until) && until === adminData.admin2faUntil && nowSec < until;
}

export async function endSessions({ auth, db, uid }) {
  await db.doc('platformAdmins/' + uid).update({ admin2faSid: FieldValue.delete(), admin2faUntil: FieldValue.delete() });
  await db.doc('adminChallenges/' + uid).delete();
  await auth.revokeRefreshTokens(uid);
}
