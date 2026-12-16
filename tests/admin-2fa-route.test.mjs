import test from 'node:test';
import assert from 'node:assert/strict';
import { FieldValue } from 'firebase-admin/firestore';
import { createHandler } from '../api/admin-2fa.js';
import { requireAdmin, requireAdminIdentity } from '../api/_lib/admin-common.js';
import { lookupCustomer, manageCustomerAccess } from '../api/_lib/customer-access.js';
import { createDemo, runCleanupRequest } from '../api/_lib/demo-accounts.js';
import { manageCustomer, CustomerError } from '../api/_lib/customer-management.js';
import { hashIp } from '../api/_lib/admin-2fa.js';

const required = { status: 401, code: 'TWO_STEP_REQUIRED' };
function fixture() {
  let time = Date.now();
  const now = () => time;
  const decoded = { uid: 'a', email: 'alice@example.test', auth_time: Math.floor(time / 1000) };
  const admin = { enabled: true };
  const docs = new Map([['platformAdmins/a', admin]]);
  const db = {
    collection(name) {
      return {
        add: data => docs.set(name + '/' + docs.size, data),
        where(field, op, value) {
          assert.equal(op, '==');
          return { get: async () => ({ docs: [...docs]
            .filter(([path, data]) => path.startsWith(name + '/') && data[field] === value)
            .map(([path, data]) => ({ id: path.split('/')[1], data: () => data })) }) };
        }
      };
    },
    doc: path => ({
      path,
      get: async () => ({ exists: docs.has(path), data: () => structuredClone(docs.get(path)) }),
      update(fields) {
        for (const [key, value] of Object.entries(fields)) {
          if (value === FieldValue.delete()) delete docs.get(path)[key];
          else docs.get(path)[key] = value;
        }
      },
      delete: () => docs.delete(path)
    }),
    runTransaction: fn => fn({
      get: ref => ref.get(), set: (ref, data) => docs.set(ref.path, data), delete: ref => ref.delete()
    })
  };
  const issued = [], revoked = [], mail = [];
  const auth = {
    getUsers: ids => ({ users: ids.map(({ uid }) => ({ uid, email: uid === 'a' ? decoded.email : uid + '@example.test' })) }),
    verifyIdToken(token, check) {
      assert.equal(check, true);
      return { ...decoded, ...issued[token]?.claims };
    },
    createCustomToken(uid, claims) { return String(issued.push({ uid, claims }) - 1); },
    revokeRefreshTokens: uid => revoked.push(uid)
  };
  const env = { ADMIN_2FA_SECRET: 's'.repeat(32), ADMIN_SES_ACCESS_KEY_ID: 'id', ADMIN_SES_SECRET_ACCESS_KEY: 'key' };
  const handler = createHandler({ services: () => ({ auth, db }), env, now, makeMailer: () => msg => mail.push(msg) });
  async function call(action, status = 200, code, method = 'POST') {
    const headers = { authorization: 'Bearer fresh', 'x-forwarded-for': '192.0.2.1, 192.0.2.2' };
    const res = {
      setHeader(k, v) { this[k] = v; },
      status(n) { this.n = n; return this; },
      json(body) { this.body = body; }
    };
    await handler({ method, headers, body: { action, ...(typeof code === 'object' ? code : { code }), email: 'other@example.test' } }, res);
    assert.equal(res['Cache-Control'], 'no-store');
    assert.equal(res.n, status, res.body?.code);
    return res.body;
  }
  const code = () => mail.at(-1).text.match(/\d{6}/)[0];
  return { auth, db, docs, decoded, admin, issued, revoked, mail, env, call, code, now,
    advance: ms => { time += ms; }, check: token => requireAdmin(auth, db, token) };
}

test('identity passes without claims but health and all admin operations require a session', async () => {
  const { auth, db, decoded, admin, check } = fixture();
  const args = { auth, db, token: 'fresh' };
  assert.deepEqual(await requireAdminIdentity(auth, db, args.token), { uid: 'a', email: decoded.email, decoded, admin });
  await assert.rejects(check('fresh'), required);
  for (const fn of [lookupCustomer, manageCustomerAccess, createDemo]) await assert.rejects(fn(args), required);
  await assert.rejects(runCleanupRequest({ ...args, method: 'POST', bearer: args.token, env: {} }), required);
  await assert.rejects(manageCustomer(args), err => err instanceof CustomerError && err.status === 401 && err.code === required.code);
  const until = decoded.auth_time + 500;
  for (const [sid, expiry, stored] of [['wrong', until, until], ['s', 1, 1], ['s', until, until + 1], ['s', until + .5, until + .5]]) {
    Object.assign(admin, { admin2faSid: 's', admin2faUntil: stored });
    Object.assign(decoded, { admin2faSid: sid, admin2faUntil: expiry });
    await assert.rejects(check('fresh'), required);
  }
});

test('POST, identity, freshness and configuration checks', async () => {
  const { call, docs, decoded, env } = fixture();
  await call('send', 405, undefined, 'GET');
  env.ADMIN_2FA_SECRET = 'short';
  await call('send', 503);
  env.ADMIN_2FA_SECRET = 's'.repeat(32);
  delete env.ADMIN_SES_ACCESS_KEY_ID;
  await call('send', 503);
  decoded.auth_time -= 601;
  for (const action of ['send', 'backup', 'verify']) assert.equal((await call(action, 401)).code, 'REAUTH_REQUIRED');
  delete decoded.auth_time;
  await call('send', 401);
  docs.clear();
  for (const action of ['send', 'backup', 'verify', 'end']) assert.equal((await call(action, 403)).code, 'ADMIN_ONLY');
});

test('send uses verified token address, masks it and limits by forwarded IP', async () => {
  const { call, env, mail, decoded, docs } = fixture();
  env.ADMIN_2FA_MODE = 'OFF';
  decoded.auth_time -= 600;
  const result = await call('send');
  assert.deepEqual(Object.keys(result).sort(), ['expiresAt', 'resendAt', 'sent', 'to']);
  assert.equal(result.sent, true);
  assert.equal(result.to, 'a***@example.test');
  assert.equal(mail[0].to, decoded.email);
  assert.ok(docs.has('adminRate/ip-' + hashIp(env.ADMIN_2FA_SECRET, '192.0.2.1')));
  assert.ok((await call('send', 429)).retryAfter > 0);
});

test('verify issues matching eight hour claims, replaces previous session and end revokes', async () => {
  const { call, code, issued, revoked, check, admin, now, advance, docs } = fixture();
  await call('send');
  const wrong = await call('verify', 400, code() === '000000' ? '111111' : '000000');
  assert.equal(wrong.code, 'CODE_WRONG');
  assert.ok(wrong.triesLeft > 0);
  const first = await call('verify', 200, code());
  assert.ok(admin.admin2faSid);
  assert.deepEqual(issued, [{ uid: 'a', claims: { admin2faSid: admin.admin2faSid, admin2faUntil: Math.floor(now()/1000) + 28800 } }]);
  assert.deepEqual(await check(first.customToken), { uid: 'a', email: 'alice@example.test' });
  advance(120000);
  await call('send');
  const second = await call('verify', 200, code());
  assert.notEqual(issued[0].claims.admin2faSid, admin.admin2faSid);
  await assert.rejects(check(first.customToken), required);
  await check(second.customToken);
  advance(120000);
  await call('send');
  advance(601000);
  assert.deepEqual(await call('end'), { ok: true });
  assert.deepEqual(admin, { enabled: true });
  assert.equal(docs.has('adminChallenges/a'), false);
  assert.deepEqual(revoked, ['a']);
  await assert.rejects(check(second.customToken), required);
});

test('off still requires a session and issues one without mail', async () => {
  const { env, call, check, mail } = fixture();
  env.ADMIN_2FA_MODE = 'off';
  await assert.rejects(check('fresh'), required);
  await check((await call('send')).customToken);
  assert.deepEqual(mail, []);
  assert.equal((await call('verify', 409)).code, 'NOT_REQUIRED');
});

async function signedIn() {
  const f = fixture();
  f.docs.set('platformAdmins/b', { enabled: true });
  f.docs.set('platformAdmins/c', { enabled: false });
  await f.call('send');
  await f.call('verify', 200, f.code());
  Object.assign(f.decoded, f.issued[0].claims);
  f.mail.length = 0;
  await f.call('set-emergency', 200, '8205');
  return f;
}

test('management requires live matching claims even in off mode', async () => {
  const { call, env, decoded, admin } = fixture();
  env.ADMIN_2FA_MODE = 'off';
  for (const claims of [{}, { admin2faSid: 'old', admin2faUntil: decoded.auth_time + 60 },
    { admin2faSid: 's', admin2faUntil: decoded.auth_time }]) {
    Object.assign(decoded, claims);
    Object.assign(admin, claims, { admin2faSid: 's' });
    for (const action of ['status', 'set-emergency', 'unlock-emergency', 'ack-alert']) {
      assert.equal((await call(action, 401)).code, required.code);
    }
  }
});

test('lock and use each record one alert and notify enabled admins', async () => {
  const { call, mail, docs, now, check, decoded, issued } = await signedIn();
  for (let i = 0; i < 2; i++) await call('backup', 400, 'bad');
  assert.equal((await call('backup', 423, 'bad')).justLocked, true);
  assert.equal((await call('backup', 423, '8205')).justLocked, undefined);
  const status = await call('status');
  assert.equal(status.locked, true);
  assert.equal(status.alerts.length, 1);
  const { id } = status.alerts[0];
  assert.deepEqual(docs.get('adminSecurityEvents/' + id),
    { uid: 'a', type: 'emergency-locked', at: now(), acknowledged: false });
  await call('unlock-emergency', 200, { uid: 'a' });
  await check((await call('backup', 200, '8205')).customToken);
  Object.assign(decoded, issued.at(-1).claims);
  assert.equal((await call('status')).alerts.length, 2);
  assert.equal(docs.get('adminBackupCodes/a').fails, 0);
  assert.deepEqual(mail.map(m => m.to), [decoded.email, 'b@example.test', decoded.email, 'b@example.test']);
  for (const [i, m] of mail.entries()) {
    assert.match(m.text, i < 2 ? /locked/ : /used/);
    assert.match(m.text, /a\*\*\*@example.test/);
    assert.match(m.text, /[ء-ي]/);
    assert.doesNotMatch(m.text, /alice|8205|-/);
  }
});

test('off mode supports management beyond ten minutes and filters newest alerts', async () => {
  const { env, call, docs, advance } = await signedIn();
  env.ADMIN_2FA_MODE = 'off';
  assert.equal((await call('backup', 409, '8205')).code, 'NOT_REQUIRED');
  advance(601000);
  await call('set-emergency', 200, '5928');
  docs.set('adminBackupCodes/b', { fails: 3, locked: true, hash: 'keep' });
  await call('unlock-emergency', 403, { uid: 'c' });
  await call('unlock-emergency', 403, { uid: 'unknown' });
  await call('unlock-emergency', 200, { uid: 'b' });
  assert.deepEqual(docs.get('adminBackupCodes/b'), { fails: 0, locked: false, hash: 'keep' });
  for (let at = 0; at < 12; at++) docs.set('adminSecurityEvents/' + at,
    { uid: 'b', type: 'emergency-used', at, acknowledged: false });
  await call('ack-alert', 200, { id: '11' });
  const status = await call('status');
  assert.deepEqual(status, { hasEmergencyCode: true, locked: false,
    alerts: Array.from({ length: 10 }, (_, i) => ({ id: String(10-i), at: 10-i,
      type: 'emergency-used', email: 'b@example.test' })) });
});

test('mail errors never expose details or change success or lock responses', async t => {
  const { call, mail, docs, check } = await signedIn();
  const log = t.mock.method(console, 'error', () => {});
  mail.push = () => { throw new Error('8205 alice@example.test ' + docs.get('adminBackupCodes/a').hash); };
  await check((await call('backup', 200, '8205')).customToken);
  await call('backup', 400, 'bad');
  await call('backup', 400, 'bad');
  await call('backup', 423, 'bad');
  assert.ok(log.mock.callCount());
  for (const entry of log.mock.calls) assert.deepEqual(entry.arguments, ['ADMIN_ALERT_MAIL_FAILED']);
  assert.equal([...docs.keys()].filter(k => k.startsWith('adminSecurityEvents/')).length, 2);
});
