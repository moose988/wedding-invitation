import { promisify } from 'node:util';
import crypto from 'node:crypto';

const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const CODE_DIGITS = 6, CODE_TTL_MS = 5 * MINUTE, MAX_TRIES = 5, RESEND_MS = MINUTE;
const ACCOUNT_SENDS = { hour: 5, day: 10 }, IP_SENDS = { hour: 10, day: 30 };
const ACCOUNT_FAILS = 10, LOCK_MS = 30 * MINUTE, IP_FAILS = 30, GLOBAL_SENDS = 100;

export class TwoStepError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function hashCode(secret, uid, challengeId, code) {
  return crypto.createHmac('sha256', secret).update([uid, challengeId, code].join(':')).digest('hex');
}

export function hashIp(secret, ip) {
  return crypto.createHmac('sha256', secret).update(ip).digest('hex').slice(0, 32);
}

function windowAt(previous, time, duration) {
  return previous && time < previous.start + duration ? previous : { start: time, count: 0 };
}

function checkLimit(window, limit, duration, time) {
  if (window.count >= limit) rateLimited(window.start + duration - time);
}

function rateLimited(ms) {
  throw new TwoStepError(429, 'RATE_LIMITED', 'Please try again later.', { retryAfter: Math.ceil(ms / 1000) });
}

function countSend(doc, limits, time) {
  doc.hour = windowAt(doc.hour, time, HOUR);
  doc.day = windowAt(doc.day, time, DAY);
  checkLimit(doc.hour, limits.hour, HOUR, time);
  checkLimit(doc.day, limits.day, DAY, time);
  doc.hour.count++;
  doc.day.count++;
}

async function readState(db, tx, uid, ipHash, sending) {
  const refs = {
    challenge: db.doc('adminChallenges/' + uid),
    account: db.doc('adminRate/acct-' + uid),
    ip: db.doc('adminRate/ip-' + ipHash)
  };
  if (sending) refs.global = db.doc('adminRate/global');
  const [challenge, account, ip, global] = await Promise.all(Object.values(refs).map(ref => tx.get(ref)));
  return { refs, challenge: challenge.data(), account: account.data() ?? {}, ip: ip.data() ?? {}, global: global?.data() ?? {} };
}

function checkAccess(account, ip, time) {
  if (account.lockUntil > time) throw new TwoStepError(429, 'LOCKED', 'Sign in is temporarily locked.');
  if (ip.fails) checkLimit(windowAt(ip.fails, time, HOUR), IP_FAILS, HOUR, time);
}

export async function sendCode({ db, uid, email, ipHash, mailer, secret, now = Date.now, random = crypto.randomInt }) {
  const { code, ...result } = await db.runTransaction(async tx => {
    const { refs, account, ip, global } = await readState(db, tx, uid, ipHash, true);
    const time = now();
    checkAccess(account, ip, time);
    // Keep the cooldown even after a challenge is consumed or deleted.
    if (account.resendAt > time) rateLimited(account.resendAt - time);
    countSend(account, ACCOUNT_SENDS, time);
    countSend(ip, IP_SENDS, time);
    global.day = windowAt(global.day, time, DAY);
    checkLimit(global.day, GLOBAL_SENDS, DAY, time);
    global.day.count++;
    account.resendAt = time + RESEND_MS;
    const expiresAt = time + CODE_TTL_MS;
    const code = String(random(0, 10 ** CODE_DIGITS)).padStart(CODE_DIGITS, '0');
    const challengeId = crypto.randomUUID();
    const hash = hashCode(secret, uid, challengeId, code);
    tx.set(refs.challenge, { challengeId, hash, expiresAt, tries: 0, sentAt: time });
    tx.set(refs.account, account);
    tx.set(refs.ip, ip);
    tx.set(refs.global, global);
    return { code, challengeId, expiresAt, resendAt: account.resendAt };
  });

  try {
    await mailer({
      to: email, subject: 'Your QD Events sign in code',
      text: 'Your sign in code is ' + code + '. It works for 5 minutes. If you did not try to sign in, change your password.'
    });
  } catch {
    try {
      await db.runTransaction(async tx => {
        const ref = db.doc('adminChallenges/' + uid);
        if ((await tx.get(ref)).data()?.challengeId === result.challengeId) tx.delete(ref);
      });
    } catch {
      // The undelivered code expires in 5 minutes anyway.
    }
    throw new TwoStepError(503, 'MAIL_FAILED', 'Unable to send a sign in code.');
  }
  return result;
}

function countFailure(tx, refs, account, ip, time) {
  account.fails = windowAt(account.fails, time, HOUR);
  ip.fails = windowAt(ip.fails, time, HOUR);
  account.fails.count++;
  ip.fails.count++;
  if (account.fails.count >= ACCOUNT_FAILS) account.lockUntil = time + LOCK_MS;
  tx.set(refs.account, account);
  tx.set(refs.ip, ip);
}

export async function verifyCode({ db, uid, ipHash, code, secret, now = Date.now }) {
  // Return failures from the callback so deletions and failed attempts commit.
  const failure = await db.runTransaction(async tx => {
    const { refs, challenge, account, ip } = await readState(db, tx, uid, ipHash, false);
    const time = now();
    checkAccess(account, ip, time);
    if (!challenge || challenge.expiresAt <= time) {
      if (challenge) tx.delete(refs.challenge);
      return new TwoStepError(400, 'CODE_EXPIRED', 'Request a new sign in code.');
    }
    const wrong = () => new TwoStepError(400, 'CODE_WRONG', 'Incorrect sign in code.', {
      triesLeft: MAX_TRIES - challenge.tries
    });
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return wrong();
    const actual = hashCode(secret, uid, challenge.challengeId, code);
    if (crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(challenge.hash, 'hex'))) {
      tx.delete(refs.challenge);
      return;
    }
    challenge.tries++;
    countFailure(tx, refs, account, ip, time);
    if (challenge.tries >= MAX_TRIES) tx.delete(refs.challenge);
    else tx.set(refs.challenge, challenge);
    return wrong();
  });
  if (failure) throw failure;
  return { ok: true };
}

const scrypt = promisify(crypto.scrypt);
const fourDigits = code => typeof code === 'string' && /^\d{4}$/.test(code);

export async function hashEmergencyCode(secret, uid, code, salt) {
  const input = crypto.createHmac('sha256', secret).update(uid + ':' + code).digest();
  const key = await scrypt(input, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 });
  return key.toString('hex');
}

// Legacy single use records have no lock state.
export function hasEmergencyCode(data) {
  return typeof data?.locked === 'boolean' && Number.isInteger(data.fails);
}

export async function setEmergencyCode({ db, uid, code, secret, now = Date.now }) {
  if (!fourDigits(code) || /^(\d)\1{3}$/.test(code) ||
      '0123456789'.includes(code) || '9876543210'.includes(code)) {
    throw new TwoStepError(400, 'INVALID_EMERGENCY_CODE', 'Choose four digits without a repeated digit throughout or a straight run.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await hashEmergencyCode(secret, uid, code, salt);
  await db.runTransaction(async tx => {
    tx.set(db.doc('adminBackupCodes/' + uid), { salt, hash, fails: 0, locked: false, updatedAt: now() });
  });
}

export async function useEmergencyCode({ db, uid, ipHash, code, secret, now = Date.now }) {
  const ref = db.doc('adminBackupCodes/' + uid);
  const failure = await db.runTransaction(async tx => {
    const { refs, account, ip } = await readState(db, tx, uid, ipHash, false);
    const time = now();
    checkAccess(account, ip, time);
    const data = (await tx.get(ref)).data();
    if (!hasEmergencyCode(data)) throw new TwoStepError(409, 'EMERGENCY_NOT_SET', 'No emergency code is set.');
    const locked = extra => new TwoStepError(423, 'EMERGENCY_LOCKED', 'The emergency code is locked.', extra);
    if (data.locked) throw locked();

    if (fourDigits(code)) {
      const actual = await hashEmergencyCode(secret, uid, code, data.salt);
      if (crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(data.hash, 'hex'))) {
        tx.set(ref, { ...data, fails: 0 });
        return;
      }
    }
    // Return the error so both rate counters and the lock commit together.
    countFailure(tx, refs, account, ip, time);
    data.fails++;
    data.locked = data.fails >= 3;
    tx.set(ref, data);
    if (data.locked) return locked({ justLocked: true });
    return new TwoStepError(400, 'EMERGENCY_WRONG', 'Incorrect emergency code.', { triesLeft: 3 - data.fails });
  });
  if (failure) throw failure;
  return { ok: true, event: 'used' };
}

export async function recordSecurityEvent({ db, type, uid, now = Date.now }) {
  await db.collection('adminSecurityEvents').add({ type, uid, at: now(), acknowledged: false });
}
