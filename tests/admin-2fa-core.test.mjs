import test from 'node:test';
import assert from 'node:assert/strict';
import crypto, { createHash, createHmac } from 'node:crypto';
import { setEmergencyCode, useEmergencyCode, sendCode, verifyCode, hashCode, hashIp, TwoStepError } from '../api/_lib/admin-2fa.js';
import { signV4, createAdminMailer } from '../api/_lib/admin-mail.js';

function fakeDb() {
  const docs = new Map(), versions = new Map();
  return {
    docs, doc: path => path, retries: 0,
    async runTransaction(callback) {
      for (;;) {
        const reads = new Map(), writes = new Map();
        const result = await callback({
          async get(path) {
            assert.equal(writes.size, 0);
            reads.set(path, versions.get(path));
            const value = structuredClone(docs.get(path));
            return { exists: value !== undefined, data: () => value };
          },
          set: (path, value) => writes.set(path, structuredClone(value)),
          delete: path => writes.set(path, undefined)
        });
        if ([...reads].some(([path, version]) => versions.get(path) !== version)) {
          this.retries++;
          continue;
        }
        for (const [path, value] of writes) {
          if (value === undefined) docs.delete(path);
          else docs.set(path, value);
          versions.set(path, (versions.get(path) ?? 0) + 1);
        }
        return result;
      }
    }
  };
}

const minute = 60000, hour = 60 * minute, challenge = 'adminChallenges/a';
function fixture() {
  let time = 1700000000000, number = 12345;
  const db = fakeDb(), mail = [];
  const args = { db, uid: 'a', ipHash: 'ip', secret: 'test', now: () => time };
  return {
    db, mail, advance: ms => { time += ms; },
    send: overrides => sendCode({ ...args, email: 'a@example.org', random: () => number++,
      mailer: async message => { mail.push(message); }, ...overrides }),
    verify: (code, overrides) => verifyCode({ ...args, code, ...overrides })
  };
}

function rejects(promise, code, status = 400, extra) {
  return assert.rejects(promise, error => {
    assert.ok(error instanceof TwoStepError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    if (extra) assert.deepEqual(error.extra, extra);
    return true;
  });
}

test('only the recipient gets the code and storage uses scoped HMACs', async () => {
  const f = fixture();
  const result = await f.send();
  assert.deepEqual(f.mail, [{ to: 'a@example.org', subject: 'Your QD Events sign in code',
    text: 'Your sign in code is 012345. It works for 5 minutes. If you did not try to sign in, change your password.' }]);
  const stored = f.db.docs.get(challenge);
  const hmac = value => createHmac('sha256', 'test').update(value).digest('hex');
  assert.equal(hashIp('test', 'ip'), hmac('ip').slice(0, 32));
  assert.equal(hashCode('test', 'a', result.challengeId, '012345'), stored.hash);
  assert.deepEqual(stored, { challengeId: result.challengeId, hash: hmac('a:' + result.challengeId + ':012345'),
    tries: 0, sentAt: 1700000000000, expiresAt: 1700000300000 });
  assert.deepEqual(result, { challengeId: stored.challengeId, expiresAt: stored.expiresAt, resendAt: stored.sentAt + minute });
  assert.doesNotMatch(JSON.stringify([...f.db.docs]), /"\d{6}"/);
});

test('resend waits one minute and invalidates the previous code', async () => {
  const f = fixture();
  const first = await f.send();
  f.advance(59500);
  await rejects(f.send(), 'RATE_LIMITED', 429, { retryAfter: 1 });
  f.advance(500);
  assert.notEqual((await f.send()).challengeId, first.challengeId);
  await rejects(f.verify('012345'), 'CODE_WRONG', 400, { triesLeft: 4 });
  assert.deepEqual(await f.verify('012346'), { ok: true });
});

for (const [scope, limit, step, options] of [
  ['account hourly', 5, minute, () => ({})],
  ['account daily', 10, hour, () => ({})],
  ['IP hourly', 10, minute, i => ({ uid: String(i) })],
  ['IP daily', 30, 10 * minute, i => ({ uid: String(i) })],
  ['global daily', 100, minute, i => ({ uid: String(i), ipHash: String(i) })]
]) {
  test(scope + ' send limit', async () => {
    const f = fixture();
    for (let i = 0; i < limit; i++) {
      await f.send(options(i));
      f.advance(step);
    }
    await rejects(f.send(options(limit)), 'RATE_LIMITED', 429);
    assert.equal(f.mail.length, limit);
    f.advance(24 * hour);
    await f.send(options(limit));
  });
}

test('single use and expiry both remove the challenge', async () => {
  const f = fixture();
  await f.send();
  assert.deepEqual(await f.verify('012345'), { ok: true });
  await rejects(f.verify('012345'), 'CODE_EXPIRED');
  f.advance(minute);
  await f.send();
  f.advance(5 * minute);
  await rejects(f.verify('012346'), 'CODE_EXPIRED');
  assert.ok(!f.db.docs.has(challenge));
});

test('malformed codes cost no tries, five misses delete, ten lock for thirty minutes', async () => {
  const f = fixture();
  for (let round = 0; round < 2; round++) {
    await f.send();
    for (const value of ['abcdef', '12345', 123456]) await rejects(f.verify(value), 'CODE_WRONG', 400, { triesLeft: 5 });
    for (let triesLeft = 4; triesLeft >= 0; triesLeft--) {
      await rejects(f.verify('999999'), 'CODE_WRONG', 400, { triesLeft });
    }
    assert.ok(!f.db.docs.has(challenge));
    if (!round) f.advance(minute);
  }
  f.advance(30 * minute - 1);
  await rejects(f.send(), 'LOCKED', 429);
  await rejects(f.verify('012346'), 'LOCKED', 429);
  f.advance(1);
  await f.send();
});

test('IP failures are shared across accounts', async () => {
  const f = fixture();
  await f.send();
  for (let i = 0; i < 6; i++) {
    const opts = { uid: String(i) };
    await f.send(opts);
    for (let j = 0; j < 5; j++) await rejects(f.verify('999999', opts), 'CODE_WRONG');
  }
  await rejects(f.verify('012345'), 'RATE_LIMITED', 429);
  f.advance(minute);
  await rejects(f.send(), 'RATE_LIMITED', 429);
});

test('concurrent verifies have one winner', async () => {
  const f = fixture();
  await f.send();
  const results = await Promise.allSettled([f.verify('012345'), f.verify('012345')]);
  assert.deepEqual(results.map(r => r.value?.ok ?? r.reason.code).sort(), ['CODE_EXPIRED', true]);
  assert.equal(f.db.retries, 1);
});

test('mail failure removes only the failed challenge and hides details', async () => {
  for (const replace of [false, true]) {
    const f = fixture();
    await assert.rejects(f.send({ mailer: async ({ text }) => {
      if (replace) { f.advance(minute); await f.send(); }
      throw new Error(text);
    } }), error => {
      assert.doesNotMatch(String(error), /012345/);
      return error.code === 'MAIL_FAILED' && error.status === 503;
    });
    assert.equal(f.db.docs.has(challenge), replace);
    if (replace) await f.verify('012346');
  }
});

test('mail failure remains MAIL_FAILED when cleanup transaction fails', async () => {
  const f = fixture();
  const runTransaction = f.db.runTransaction.bind(f.db);
  let transactions = 0;
  f.db.runTransaction = async callback => {
    if (++transactions === 2) throw new Error('cleanup transaction details');
    return runTransaction(callback);
  };
  await assert.rejects(f.send({ mailer: async () => { throw new Error('mailer details'); } }), error => {
    assert.ok(error instanceof TwoStepError);
    assert.equal(error.code, 'MAIL_FAILED');
    assert.doesNotMatch(error.message, /mailer details|cleanup transaction details|012345/);
    return true;
  });
});

const credentials = { region: 'us-east-1', accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
test('AWS IAM ListUsers published signature', () => {
  const signed = signV4({ ...credentials, service: 'iam', method: 'GET', path: '/',
    query: 'Action=ListUsers&Version=2010-05-08', headers: { host: 'iam.amazonaws.com',
      'content-type': 'application/x-www-form-urlencoded; charset=utf-8', 'x-amz-date': '20150830T123600Z' } });
  assert.equal(signed.signature, '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
});

test('SES validates recipients, signs JSON, drains responses and hides errors', async () => {
  let request, drained = false;
  const send = createAdminMailer({ ...credentials, from: 'from@example.org', fetchImpl: async (url, init) => {
    request = { url, ...init };
    return { status: 403, text: async () => { drained = true; return init.body; } };
  } });
  await assert.rejects(send({ to: 'bad@address' }), { name: 'MailError', message: 'Invalid recipient' });
  assert.equal(request, undefined);
  await assert.rejects(send({ to: 'a@example.org', subject: 'Test', text: '012345' }),
    { name: 'MailError', message: 'SES answered 403' });
  assert.ok(drained);
  assert.equal(request.url, 'https://email.us-east-1.amazonaws.com/v2/email/outbound-emails');
  assert.equal(request.method, 'POST');
  assert.deepEqual(JSON.parse(request.body).Destination.ToAddresses, ['a@example.org']);
  assert.equal(request.headers['x-amz-content-sha256'], createHash('sha256').update(request.body).digest('hex'));
  assert.match(request.headers.Authorization, /\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date,/);
});

const path = 'adminBackupCodes/a';
function emergency() {
  const db = fakeDb();
  const args = { db, uid: 'a', secret: 'pepper', now: () => 5000, ipHash: 'ip' };
  return { docs: db.docs, set: code => setEmergencyCode({ ...args, code }),
    use: code => useEmergencyCode({ ...args, code }) };
}

test('emergency code validation, scoped derivation, replacement and reuse', async t => {
  const { docs, set, use } = emergency();
  await rejects(use('0528'), 'EMERGENCY_NOT_SET', 409);
  for (const code of [5281, '528', 'abcd', '1111', '0123', '1234', '9876', '3210']) {
    await rejects(set(code), 'INVALID_EMERGENCY_CODE');
  }
  await set('0528');
  const { salt } = docs.get(path);
  const input = createHmac('sha256', 'pepper').update('a:0528').digest();
  const hash = crypto.scryptSync(input, Buffer.from(salt, 'hex'), 32).toString('hex');
  assert.deepEqual(docs.get(path), { salt, hash, updatedAt: 5000, locked: false, fails: 0 });
  const compare = t.mock.method(crypto, 'timingSafeEqual');
  await rejects(use('6528'), 'EMERGENCY_WRONG', 400, { triesLeft: 2 });
  await rejects(use('bad'), 'EMERGENCY_WRONG', 400, { triesLeft: 1 });
  assert.deepEqual(await use('0528'), { ok: true, event: 'used' });
  assert.ok(compare.mock.callCount() >= 2);
  assert.equal(docs.get(path).fails, 0);
  await use('0528');
  await set('8205');
  assert.notEqual(docs.get(path).salt, salt);
  await rejects(use('0528'), 'EMERGENCY_WRONG');
});

test('concurrent misses lock once and further attempts cost nothing', async () => {
  const { docs, set, use } = emergency();
  await set('0528');
  await rejects(use('bad'), 'EMERGENCY_WRONG');
  await rejects(use('bad'), 'EMERGENCY_WRONG');
  const results = await Promise.allSettled([use('bad'), use('bad')]);
  assert.equal(results.filter(r => r.reason.extra.justLocked).length, 1);
  await rejects(use('0528'), 'EMERGENCY_LOCKED', 423, {});
  assert.equal(docs.get(path).fails, 3);
  for (const key of ['acct-a', 'ip-ip']) assert.equal(docs.get('adminRate/' + key).fails.count, 3);
});

test('emergency attempts respect shared account and IP limits', async () => {
  const { docs, set, use } = emergency();
  await set('0528');
  docs.set('adminRate/acct-a', { lockUntil: 6000 });
  await rejects(use('0528'), 'LOCKED', 429);
  docs.delete('adminRate/acct-a');
  docs.set('adminRate/ip-ip', { fails: { start: 5000, count: 30 } });
  await rejects(use('0528'), 'RATE_LIMITED', 429);
});
