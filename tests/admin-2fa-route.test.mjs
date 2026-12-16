import test from 'node:test';
import assert from 'node:assert/strict';
import { FieldValue } from 'firebase-admin/firestore';
import { createHandler } from '../api/admin-2fa.js';
import { requireAdmin, requireAdminIdentity } from '../api/_lib/admin-common.js';
import { lookupCustomer, manageCustomerAccess } from '../api/_lib/customer-access.js';
import { createDemo, runCleanupRequest } from '../api/_lib/demo-accounts.js';
import { manageCustomer, CustomerError } from '../api/_lib/customer-management.js';
import { hashIp, hashBackupCode } from '../api/_lib/admin-2fa.js';

const required = { status: 401, code: 'TWO_STEP_REQUIRED' };
function fixture() {
  let time = Date.now();
  const now = () => time;
  const decoded = { uid: 'a', email: 'alice@example.test', auth_time: Math.floor(time / 1000) };
  const admin = { enabled: true };
  const docs = new Map([['platformAdmins/a', admin]]);
  const db = {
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
    await handler({ method, headers, body: { action, code, email: 'other@example.test' } }, res);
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

test('backup needs the IP secret and required mode but works without SES', async () => {
  const { env, call, docs, check, mail } = fixture();
  const salt = 'ab'.repeat(16), code = 'ABCDE23456';
  docs.set('adminBackupCodes/a', { salt, hash: await hashBackupCode(code, salt) });
  delete env.ADMIN_SES_ACCESS_KEY_ID;
  env.ADMIN_2FA_MODE = 'off';
  assert.equal((await call('backup', 409, code)).code, 'NOT_REQUIRED');
  env.ADMIN_2FA_MODE = 'required';
  env.ADMIN_2FA_SECRET = '';
  assert.equal((await call('backup', 503, code)).code, 'NOT_CONFIGURED');
  env.ADMIN_2FA_SECRET = 's'.repeat(32);
  await check((await call('backup', 200, code)).customToken);
  assert.equal((await call('backup', 400, code)).code, 'BACKUP_WRONG');
  assert.deepEqual(mail, []);
});
