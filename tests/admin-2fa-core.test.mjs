import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { makeBackupCode, normalizeBackupCode, hashBackupCode, useBackupCode, sendCode, verifyCode, hashCode, hashIp, TwoStepError } from '../api/_lib/admin-2fa.js';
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

test('backup alphabet, grouping and normalization', () => {
  const { code, display } = makeBackupCode({});
  assert.match(code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{10}$/);
  assert.equal(display, code.slice(0, 5) + ' ' + code.slice(5));
  assert.equal(normalizeBackupCode(' ab-cde 23456 '), 'ABCDE23456');
  for (const value of [null, 123, 'ABCDE2345', 'ABCDE234560', 'ABCDE01IO2']) {
    assert.equal(normalizeBackupCode(value), null);
  }
});

const backupPath = 'adminBackupCodes/a';
async function backupFixture() {
  const { db } = fixture(), salt = 'ab'.repeat(16);
  db.docs.set(backupPath, { salt, hash: await hashBackupCode('ABCDE23456', salt) });
  return { db, use: (code = 'abcde 23456') => useBackupCode({ db, uid: 'a', ipHash: 'ip', code }) };
}

test('only one simultaneous backup attempt succeeds and missing codes count as failures', async () => {
  const { db, use } = await backupFixture();
  const results = await Promise.allSettled([use(), use()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.reason).reason.code, 'BACKUP_WRONG');
  assert.equal(db.docs.has(backupPath), false);
  await rejects(use(), 'BACKUP_WRONG');
  assert.equal(db.docs.get('adminRate/ip-ip').fails.count, 2);
});

test('wrong and malformed backups share email limits and lock even the correct code', async () => {
  const { db, use } = await backupFixture();
  await rejects(use('ABCDE23457'), 'BACKUP_WRONG');
  for (let i = 1; i < 10; i++) await rejects(use('bad'), 'BACKUP_WRONG');
  for (const key of ['acct-a', 'ip-ip']) assert.equal(db.docs.get('adminRate/' + key).fails.count, 10);
  await rejects(use(), 'LOCKED', 429);
  db.docs.delete('adminRate/acct-a');
  db.docs.get('adminRate/ip-ip').fails.count = 30;
  await rejects(use(), 'RATE_LIMITED', 429);
  assert.ok(db.docs.has(backupPath));
});

test('backup operator validates email and refuses unsafe targets before connecting', async () => {
  const { parseCommandLine, resolveTarget, confirmProduction } = await import('../scripts/issue-staff-backup-code.mjs');
  for (const args of [[], ['--email', 'bad'], ['--other']]) assert.throws(() => parseCommandLine(args));
  const options = parseCommandLine(['--email', ' A@example.test ']);
  assert.equal(options.email, 'a@example.test');
  const local = { FIRESTORE_EMULATOR_HOST: 'localhost:8080', FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' };
  assert.equal(resolveTarget(options, local).emulator, true);
  for (const overrides of [{}, { apply: true }, { project: 'prod' }]) {
    assert.throws(() => resolveTarget({ ...options, ...overrides }, {}));
  }
  const prod = { ...options, apply: true, project: 'prod' };
  assert.throws(() => resolveTarget(prod, local));
  assert.throws(() => resolveTarget(prod, { FIRESTORE_EMULATOR_HOST: 'localhost:8080' }));
  assert.throws(() => resolveTarget(prod, { ...local, FIRESTORE_EMULATOR_HOST: 'remote:8080' }));
  assert.equal(resolveTarget(prod, {}).emulator, false);
  await assert.rejects(confirmProduction(prod, { isTTY: true }, { isTTY: false }), /terminal/);
  const { PassThrough } = await import('node:stream');
  function answer(text) {
    const terminal = () => Object.assign(new PassThrough(), { isTTY: true });
    const input = terminal();
    const result = confirmProduction(prod, input, terminal());
    input.end(text);
    return result;
  }
  await assert.rejects(answer('wrong\n'), /Confirmation/);
  await assert.rejects(answer(''), /Confirmation/);
  await answer('prod\n');
});
