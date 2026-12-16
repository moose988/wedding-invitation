import test from 'node:test';
import assert from 'node:assert/strict';
import { setOwnPassword } from '../api/_lib/account-password.js';
import { manageCustomer } from '../api/_lib/customer-management.js';
import handler from '../api/account-password.js';

function fixture() {
  const calls = [];
  const decoded = { uid: 'customer', auth_time: 1000, mustChangePassword: true };
  const session = { admin2faSid: 'test-session', admin2faUntil: Math.floor(Date.now() / 1000) + 3600 };
  const paths = new Set(['customerDirectory/customer', 'platformAdmins/admin']);
  const email = 'customer@example.test';
  const auth = {
    async verifyIdToken(token, checkRevoked) {
      assert.equal(checkRevoked, true);
      if (token === 'invalid') throw new Error();
      return decoded;
    },
    async getUser() { return { email, customClaims: { seatingEditor: true, ...(decoded.uid === 'customer' && { mustChangePassword: true }) } }; },
    async updateUser(...args) { calls.push(['update', ...args]); },
    async setCustomUserClaims(...args) { calls.push(['claims', ...args]); },
    async revokeRefreshTokens(uid) { calls.push(['revoke', uid]); },
  };
  const empty = { async get() { return { docs: [] }; } };
  const db = {
    doc: path => ({ get: async () => ({ exists: paths.has(path), data: () => ({ enabled: true, email, ...(path === 'platformAdmins/admin' ? session : {}) }) }) }),
    collectionGroup: () => ({ where: () => empty }),
    collection: () => empty,
  };
  const input = { auth, db, token: 'valid', password: 'x'.repeat(8), now: 1000000 };
  return { calls, decoded, paths, input, session };
}

for (const [name, change, status, code] of [
  ['missing token', f => f.input.token = '', 401, 'UNAUTHENTICATED'],
  ['bad token', f => f.input.token = 'invalid', 401, 'UNAUTHENTICATED'],
  ['missing claim', f => delete f.decoded.mustChangePassword, 409, 'NOT_REQUIRED'],
  ['old session', f => f.decoded.auth_time -= 660, 401, 'REAUTH_REQUIRED'],
  ['missing sign in time', f => delete f.decoded.auth_time, 401, 'REAUTH_REQUIRED'],
  ...['x'.repeat(7), 'x'.repeat(129), '        x', null].map((value, i) =>
    ['weak password ' + i, f => f.input.password = value, 400, 'WEAK_PASSWORD']),
]) {
  test('setOwnPassword rejects ' + name, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(setOwnPassword(f.input), { status, code });
    assert.deepEqual(f.calls, []);
  });
}

test('setOwnPassword clears a stale admin claim without changing the password', async () => {
  const { calls, input, paths } = fixture();
  paths.add('platformAdmins/customer');
  await assert.rejects(setOwnPassword(input), { status: 409, code: 'NOT_REQUIRED' });
  assert.deepEqual(calls, [['claims', 'customer', { seatingEditor: true }]]);
});

test('setOwnPassword removes only the password claim before revocation', async () => {
  const { calls, input } = fixture();
  assert.deepEqual(await setOwnPassword(input), { ok: true });
  assert.deepEqual(calls, [
    ['update', 'customer', { password: input.password }],
    ['claims', 'customer', { seatingEditor: true }],
    ['revoke', 'customer'],
  ]);
});

for (const method of ['updateUser', 'setCustomUserClaims']) {
  test(method + ' failure stops subsequent writes', async () => {
    const { calls, input } = fixture();
    const failure = new Error('failed');
    input.auth[method] = async () => { throw failure; };
    await assert.rejects(setOwnPassword(input), failure);
    assert.deepEqual(calls.map(call => call[0]), method === 'updateUser' ? [] : ['update']);
  });
}

test('non admin cannot require a password change', async () => {
  const { calls, input } = fixture();
  await assert.rejects(manageCustomer({ ...input, action: 'require-password-change', userId: 'other' }), { status: 403 });
  assert.deepEqual(calls, []);
});

for (const action of ['require-password-change', 'password']) {
  test(action + ' merges the claim before any password reset', async () => {
    const { calls, input, decoded, session } = fixture();
    Object.assign(decoded, session, { uid: 'admin' });
    await manageCustomer({ ...input, action, userId: 'customer' });
    const expected = action === 'password' ? [['update', 'customer', { password: input.password }], ['revoke', 'customer']] : [];
    expected.unshift(['claims', 'customer', { seatingEditor: true, mustChangePassword: true }]);
    assert.deepEqual(calls, expected);
  });
}

function response() {
  const res = {
    setHeader(key, value) { this[key] = value; },
    status(status) { this.statusCode = status; return this; },
    json(body) { this.body = body; },
  };
  return res;
}

test('invalid JSON returns the admin error with status 400', async () => {
  const res = response();
  await handler({
    method: 'POST',
    headers: { authorization: 'Bearer t1' },
    get body() { throw new SyntaxError('invalid JSON'); },
  }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'INVALID_JSON');
  assert.ok(res.body.error);
});

test('GET is rejected without caching', async () => {
  const res = response();
  await handler({ method: 'GET' }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.body.code, 'METHOD_NOT_ALLOWED');
  assert.equal(res['Cache-Control'], 'no-store');
});
