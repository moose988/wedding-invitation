// Album lock: a 4-digit owner code over photo content and metadata, against the real handler and store over FakeDynamo.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createBackupHandler } from '../src/backup.mjs';
import { LOCK, checkCode, hashCode, lockFingerprint, lockoutMs, openCursor, sealCursor, signUnlockToken, verifyUnlockToken } from '../src/lib.mjs';
import { createAdminSweep, createDemoSweep } from '../src/purge.mjs';
import { ADMIN, CUSTOMER, FakeDynamo, SECRET, harness, jpeg } from './helpers.mjs';

const EMAIL = 'Owner.Name@Example.COM', email = EMAIL.toLowerCase(), MIN = 60 * 1000, DAY = 24 * 60 * MIN, START = 1_800_000_000_000;
const users = { 'customer-token': { uid: CUSTOMER, email: EMAIL }, 'admin-token': { uid: ADMIN, email: 'admin@qd.test' }, 'other-token': { uid: 'other-uid', email: 'other@example.com' }, 'plain-token': CUSTOMER, 'third-token': { uid: 'third-uid', email: 'third@example.com' }, 'fourth-token': { uid: 'fourth-uid', email: 'fourth@example.com' } };
const FRESH = LOCK.freshMs;
// Every response of every test goes through this: no body may carry the hash, its parts, any stored email, or try state.
const SECRETS = ['scrypt', email, 'admin@qd.test', 'other@example.com', '"hash"', 'setBy', 'lockouts', '"lockedUntil"', '"reset"', 'lastLockout', 'LOCKTRY', 'spent', '"events"', 'eventSeq', 'owner-added', '"owners":{', 'LOCKCEILING', 'third@example.com'];
function lockHarness(options = {}) {
  let now = START;
  const h = harness({ clock: () => now, verifyOwner: async t => { if (!users[t]) throw new Error('bad'); return users[t]; }, ...options });
  const raw = h.call;
  h.call = async (method, path, { unlock, ...rest } = {}) => {
    const r = await raw(method, path, { ...rest, headers: { ...rest.headers, ...(unlock ? { 'x-album-unlock': unlock } : {}) } });
    const text = JSON.stringify(r.body) || '';
    for (const s of SECRETS) assert.ok(!text.toLowerCase().includes(s.toLowerCase()), `${method} ${path} leaked ${s}: ${text}`);
    return r;
  };
  h.tick = ms => { now += ms; }; h.now = () => now;
  h.meta = id => h.dynamo.dump().find(i => i.pk === `BUCKET#${id}` && i.sk === 'META');
  h.lock = id => h.meta(id)?.lock;
  h.tries = (id, uid = CUSTOMER) => h.dynamo.dump().find(i => i.pk === `BUCKET#${id}` && i.sk === `LOCKTRY#${uid}`);
  h.budget = (uid = CUSTOMER) => h.dynamo.dump().find(i => i.pk === `UID#${uid}` && i.sk === 'LOCKBUDGET');
  h.ceiling = id => h.dynamo.dump().find(i => i.pk === `BUCKET#${id}` && i.sk === 'LOCKCEILING');
  h.countSpends = () => { let n = 0; const spend = h.store.spendLockTry; h.store.spendLockTry = async (...args) => { const out = await spend(...args); n += 1; return out; }; return () => n; };
  return h;
}
async function lockedBucket(h, code = '2468', owners = [CUSTOMER, 'other-uid']) {
  const id = (await h.createBucket({ owners })).body.id;
  const guest = (await h.call('POST', `/b/${id}/guest`)).body;
  const set = await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  return { id, guest, token: set.body.unlockToken };
}
const unlock = (h, id, code, token = 'customer-token') => h.call('POST', `/b/${id}/lock/unlock`, { token, body: { code } });
const wrong = async (h, id, n, token = 'customer-token') => { let r; for (let i = 0; i < n; i++) r = await unlock(h, id, '0000', token); return r; };
async function photo(h, id, guest, pid = 'p1') {
  const image = await jpeg(), thumb = await jpeg(60, 40), g = await h.upload(guest.token, id, pid, image, thumb);
  assert.equal((await h.call('POST', `/b/${id}/photos/${pid}/commit`, { token: guest.token, body: { uploadId: g.body.uploadId, name: 'Amelia' } })).status, 200);
  return { imageKey: `buckets/${id}/photos/${pid}/${g.body.uploadId}.jpg`, deletedId: `${pid}.${g.body.uploadId}` };
}
const backUp = (h, key) => createBackupHandler({ store: h.store, files: h.files })({ Records: [{ messageId: key, body: JSON.stringify({ Records: [{ s3: { object: { key } } }] }) }] });

// ---------- hashing, tokens, cursors ----------
test('codes are stored as salted scrypt hashes, and only those exact parameters are ever checked', async () => {
  const a = await hashCode('1234'), b = await hashCode('1234');
  assert.match(a, /^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/); assert.ok(LOCK.N >= 2 ** 15);
  assert.equal(Buffer.from(a.split('$')[4], 'base64').length, 16, '16-byte salt');
  assert.notEqual(a, b, 'a fresh salt every time');
  assert.equal(await checkCode('1234', a), true); assert.equal(await checkCode('1235', a), false);
  const [, , , , salt, key] = a.split('$');
  for (const bad of [`scrypt$65536$8$1$${salt}$${key}`, `scrypt$16384$8$1$${salt}$${key}`, `scrypt$32768$16$1$${salt}$${key}`, `scrypt$32768$8$2$${salt}$${key}`, `scrypt$32768$8$1$c2FsdA==$${key}`, `scrypt$32768$8$1$${salt}$aGFzaA==`, `${a}$x`, 'nonsense', '']) {
    assert.equal(await checkCode('1234', bad), false, bad);
  }
});
test('unlock tokens are bound to bucket, account, version, the hash salt and an hour, and are not guest tokens', async () => {
  const hash = await hashCode('1234'), claims = { bucketId: 'b-1', uid: 'u1', version: 7, hash }, { unlockToken, expiresAt } = signUnlockToken(SECRET, claims, 1000);
  assert.equal(expiresAt, 1000 + 60 * MIN); assert.match(unlockToken, /^u\.[\w-]+\.[\w-]+$/);
  assert.equal(verifyUnlockToken(SECRET, unlockToken, claims, 2000), true);
  assert.equal(JSON.parse(Buffer.from(unlockToken.split('.')[1], 'base64url')).s, lockFingerprint(hash));
  for (const other of [{ bucketId: 'b-2' }, { uid: 'u2' }, { version: 8 }, { hash: await hashCode('1234') }, { version: undefined }, { version: '7' }, { hash: undefined }]) {
    assert.equal(verifyUnlockToken(SECRET, unlockToken, { ...claims, ...other }, 2000), false, JSON.stringify(other));
  }
  assert.equal(verifyUnlockToken(SECRET, unlockToken, claims, expiresAt), false, 'expired');
  assert.equal(verifyUnlockToken('y'.repeat(40), unlockToken, claims, 2000), false);
  assert.equal(verifyUnlockToken(SECRET, unlockToken.slice(0, -2) + 'AA', claims, 2000), false);
  const [, body] = unlockToken.split('.');
  assert.equal(verifyUnlockToken(SECRET, `u.${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`, claims, 2000), false, 'signed with the raw guest secret');
  assert.deepEqual([lockoutMs(0), lockoutMs(1), lockoutMs(2), lockoutMs(6), lockoutMs(7), lockoutMs(500)], [15 * MIN, 30 * MIN, 60 * MIN, 960 * MIN, 1440 * MIN, 1440 * MIN]);
});
test('sealed cursors open only with the same secret and scope, and refuse tampering', () => {
  const sealed = sealCursor(SECRET, 'eyJzayI6IlBIT1RPI3AxIn0', 'redrive:b-1');
  assert.ok(!sealed.includes('eyJ')); assert.equal(openCursor(SECRET, sealed, 'redrive:b-1'), 'eyJzayI6IlBIT1RPI3AxIn0');
  assert.equal(sealCursor(SECRET, null, 'x'), null); assert.equal(openCursor(SECRET, undefined, 'x'), undefined);
  for (const [cursor, scope, secret] of [[sealed, 'redrive:b-2', SECRET], [sealed, 'restore-all:b-1', SECRET], [sealed, 'redrive:b-1', 'y'.repeat(40)], [sealed.slice(0, -2) + 'AA', 'redrive:b-1', SECRET], ['eyJzayI6IlBIT1RPI3AxIn0', 'redrive:b-1', SECRET], ['c.AAAA', 'redrive:b-1', SECRET], [42, 'redrive:b-1', SECRET]]) {
    assert.throws(() => openCursor(secret, cursor, scope), e => e.code === 'INVALID_CURSOR', String(cursor));
  }
});

// ---------- set, change, remove ----------
test('owner sets, changes and removes the code', async () => {
  const h = lockHarness(), { id, token } = await lockedBucket(h);
  const lock = h.lock(id);
  assert.match(lock.hash, /^scrypt\$/); assert.equal(lock.email, email, 'the email from the ID token, lowercased');
  assert.deepEqual([lock.version, lock.setBy, lock.setAt], [START, CUSTOMER, START]);
  const view = await h.call('GET', `/b/${id}`, { token: 'customer-token' });
  assert.deepEqual([view.body.locked, view.body.lockedOutUntil, view.body.canUnlock, view.body.lock], [true, null, true, undefined]);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: token })).status, 200, 'the setter gets a token');
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '1111' } })).body.code, 'ALREADY_LOCKED');
  for (const code of ['123', '12345', 1234, '12a4', '١٢٣٤', ' 1234', '1234\n', null]) assert.equal((await unlock(h, id, code)).body.code, 'INVALID_CODE', JSON.stringify(code));
  assert.equal((await h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '99' } })).body.code, 'INVALID_CODE');
  assert.equal(h.tries(id), undefined, 'a malformed code costs no try');

  const changed = await h.call('POST', `/b/${id}/lock/change`, { token: 'other-token', body: { code: '2468', newCode: '1357' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body)); assert.equal(changed.body.locked, true);
  assert.equal(h.lock(id).version, START + 1); assert.equal(h.lock(id).email, email, 'the reset email stays the one set first');
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'other-token', unlock: changed.body.unlockToken })).status, 200);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: token })).status, 423, 'old tokens die with the old code');
  assert.equal((await unlock(h, id, '2468')).body.code, 'WRONG_CODE');
  assert.equal((await unlock(h, id, '1357')).status, 200);
  assert.equal(h.tries(id), undefined, 'a right code clears the caller\'s counter');

  assert.equal((await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '0000' } })).body.code, 'WRONG_CODE');
  assert.ok(h.lock(id), 'a wrong code removes nothing');
  const removed = await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '1357' } });
  assert.deepEqual([removed.status, removed.body], [200, { locked: false }]);
  assert.equal(h.lock(id), undefined);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token' })).status, 200);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.locked, false);
  for (const action of ['/unlock', '/change', '/remove']) assert.equal((await h.call('POST', `/b/${id}/lock${action}`, { token: 'customer-token', body: { code: '1357', newCode: '1111' } })).body.code, 'NOT_LOCKED', action);
  const again = await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } });
  assert.equal(again.status, 200);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: token })).status, 423, 'a token from the first lock stays dead');
});
test('set again in the same millisecond with the same version: the old token is still dead, because of the salt', async () => {
  const h = lockHarness(), { id, token } = await lockedBucket(h, '2468');
  await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '2468' } });
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } })).status, 200);
  assert.equal(h.lock(id).version, START, 'the clock did not move: same version as the first lock');
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: token })).status, 423);
});
test('platform admins can never use the code, even when listed as owners, and keep every route without photos', async () => {
  const h = lockHarness(), id = (await h.createBucket({ owners: [CUSTOMER, ADMIN] })).body.id;
  assert.deepEqual((await h.call('POST', `/b/${id}/lock`, { token: 'admin-token', body: { code: '1234' } })).body.code, 'OWNER_ONLY');
  assert.equal(h.lock(id), undefined, 'an admin cannot put a code on a customer album');
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '1234' } })).status, 200);
  for (const action of ['', '/change', '/remove', '/unlock']) {
    const r = await h.call('POST', `/b/${id}/lock${action}`, { token: 'admin-token', body: { code: '1234', newCode: '0000' } });
    assert.deepEqual([r.status, r.body.code], [403, 'OWNER_ONLY'], action || 'set');
  }
  assert.equal(h.tries(id, ADMIN), undefined, 'refused before any try is spent'); assert.equal(h.budget(ADMIN), undefined);
  const adminView = (await h.call('GET', `/b/${id}`, { token: 'admin-token' })).body;
  assert.deepEqual([adminView.locked, adminView.canUnlock, adminView.lockedOutUntil], [true, false, null]);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.canUnlock, true);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'admin-token' })).status, 403);
  for (const [method, path, body] of [['GET', ''], ['GET', '/backups'], ['POST', '/backups/redrive', {}], ['POST', '/pause', { paused: false }], ['PUT', '/size', { gb: 20 }], ['POST', '/deleted/restore-all', {}]]) {
    assert.equal((await h.call(method, `/b/${id}${path}`, { token: 'admin-token', body })).status, 200, `${method} ${path}`);
  }
  // Guests and strangers cannot touch the lock either.
  const guest = (await h.call('POST', `/b/${id}/guest`)).body;
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: guest.token, body: { code: '1234' } })).body.code, 'HOST_ONLY');
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'other-token', body: { code: '1234' } })).body.code, 'NOT_AN_OWNER');
  // canUnlock follows the owners list: a removed owner who is not an admin cannot even load the bucket.
  await h.call('DELETE', `/b/${id}/owners/${ADMIN}`, { token: 'admin-token' });
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'admin-token' })).body.canUnlock, false);
});
test('setting needs an email in the ID token; a verifier that returns a plain uid still works for everything else', async () => {
  const h = lockHarness(), id = (await h.createBucket()).body.id;
  const r = await h.call('POST', `/b/${id}/lock`, { token: 'plain-token', body: { code: '1234' } });
  assert.deepEqual([r.status, r.body.code], [400, 'NO_EMAIL']); assert.equal(h.lock(id), undefined);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'plain-token' })).body.canUnlock, true);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'plain-token' })).status, 200);
});

// ---------- brute force ----------
test('five wrong codes lock out for 15 minutes, doubling up to a day; a right code starts over; the lockout is recorded', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  for (let i = 1; i <= 4; i++) { const r = await unlock(h, id, '0000'); assert.deepEqual([r.status, r.body.code, r.body.triesLeft], [403, 'WRONG_CODE', 5 - i]); }
  let r = await unlock(h, id, '0000');
  assert.deepEqual([r.status, r.body.code, r.body.retryAfter, r.headers['retry-after']], [429, 'ALBUM_LOCKED_OUT', 900, '900']);
  assert.deepEqual([h.tries(id).failed, h.tries(id).lockouts, h.tries(id).lockedUntil], [0, 1, START + 15 * MIN]);
  assert.deepEqual(h.lock(id).events, [{ type: 'lockout', uid: CUSTOMER, at: START }], 'kept for a notice to the owner');
  const busy = await unlock(h, id, '2468');
  assert.deepEqual([busy.status, busy.body.code, busy.headers['retry-after']], [503, 'BUSY', '1'], 'a lockout seconds old may still be lifted by a parallel right code: busy, not a day');
  h.tick(FRESH);
  assert.equal((await unlock(h, id, '2468')).body.code, 'ALBUM_LOCKED_OUT', 'not even the right code is checked while locked out');
  for (const action of ['/change', '/remove']) assert.equal((await h.call('POST', `/b/${id}/lock${action}`, { token: 'customer-token', body: { code: '2468', newCode: '1111' } })).status, 429, action);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.lockedOutUntil, START + 15 * MIN);

  h.tick(15 * MIN);
  r = await wrong(h, id, 5); assert.equal(r.body.retryAfter, 30 * 60, 'second lockout: 30 minutes');
  h.tick(30 * MIN);
  for (let i = 0; i < 4; i++) assert.equal((await h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '1111', newCode: '0000' } })).body.code, 'WRONG_CODE');
  r = await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '1111' } });
  assert.equal(r.body.retryAfter, 60 * 60, 'third lockout, through change and remove: an hour'); assert.ok(h.lock(id));

  h.tick(60 * MIN);
  h.dynamo.put({ ...h.tries(id), lockouts: 9 });
  r = await wrong(h, id, 5); assert.equal(r.body.retryAfter, 24 * 3600, 'capped at 24 hours');
  h.tick(DAY);
  await wrong(h, id, 2);
  assert.equal((await unlock(h, id, '2468')).status, 200);
  assert.equal(h.tries(id), undefined);
  r = await wrong(h, id, 5); assert.equal(r.body.retryAfter, 15 * 60, 'starts over at 15 minutes');
});
test('the fifth try is the right code: it unlocks and lifts the lockout it just set', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  await wrong(h, id, 4);
  assert.equal((await unlock(h, id, '2468')).status, 200);
  assert.equal(h.tries(id), undefined); assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.lockedOutUntil, null);
});
test('tries are per account: a co-owner\'s wrong codes never lock out the owner, and an owner\'s unlock never resets theirs', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  let r = await wrong(h, id, 5, 'other-token'); assert.equal(r.body.code, 'ALBUM_LOCKED_OUT');
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'other-token' })).body.lockedOutUntil, START + 15 * MIN);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.lockedOutUntil, null, 'no view of anyone else\'s state');
  assert.equal((await unlock(h, id, '2468')).status, 200, 'the owner is not locked out');
  assert.deepEqual([h.tries(id, 'other-uid').lockouts, h.tries(id, 'other-uid').lockedUntil], [1, START + 15 * MIN], 'the owner\'s right code left the co-owner\'s lockout alone');
  h.tick(FRESH); assert.equal((await unlock(h, id, '2468', 'other-token')).body.code, 'ALBUM_LOCKED_OUT');
  // Partial counts too: three wrong by the co-owner stay after the owner unlocks.
  h.tick(15 * MIN - FRESH); await wrong(h, id, 3, 'other-token'); await unlock(h, id, '2468');
  assert.equal(h.tries(id, 'other-uid').failed, 3);
  r = await wrong(h, id, 2, 'other-token'); assert.equal(r.body.retryAfter, 30 * 60);
});
test('an account gets at most 20 wrong codes a day across all buckets; right codes do not use the budget', async () => {
  const h = lockHarness(), a = await lockedBucket(h, '1111'), b = await lockedBucket(h, '2222');
  for (let i = 0; i < 30; i++) assert.equal((await unlock(h, a.id, '1111')).status, 200, 'right codes give their slot back');
  assert.equal(h.budget().spent.length, 0);
  await wrong(h, a.id, 5); h.tick(15 * MIN); await wrong(h, a.id, 5);   // 10, A locked 30 min
  await wrong(h, b.id, 5); h.tick(15 * MIN); await wrong(h, b.id, 4);   // 19
  let r = await unlock(h, b.id, '0000');                                // 20th
  assert.equal(r.body.code, 'ALBUM_LOCKED_OUT');
  h.tick(2 * 60 * MIN); // both per-bucket lockouts are over
  r = await unlock(h, a.id, '1111');
  assert.deepEqual([r.status, r.body.code, r.body.retryAfter], [429, 'ALBUM_LOCKED_OUT', (DAY - 2 * 60 * MIN - 30 * MIN) / 1000], 'until the oldest wrong code is a day old; the right code is not checked');
  assert.equal((await unlock(h, b.id, '2222')).body.code, 'ALBUM_LOCKED_OUT', 'everywhere');
  assert.equal((await h.call('GET', `/b/${a.id}`, { token: 'customer-token' })).body.lockedOutUntil, START + DAY);
  const c = await lockedBucket(h, '3333');
  assert.equal((await unlock(h, c.id, '3333')).body.code, 'ALBUM_LOCKED_OUT', 'a third bucket too');
  assert.equal((await unlock(h, a.id, '1111', 'other-token')).status, 200, 'other accounts are not affected');
  h.tick(DAY - 2 * 60 * MIN - 30 * MIN);
  assert.equal((await unlock(h, a.id, '1111')).status, 200, 'the oldest slot is free again');
  const spends = h.countSpends(); await wrong(h, a.id, 3);
  assert.equal(spends(), 3);
  assert.ok(h.budget().ttl * 1000 > h.now(), 'removed by TTL once it is a day old');
});
for (const n of [20, 50]) {
  test(`${n} parallel wrong guesses get exactly 5 checks between them`, async () => {
    const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) }), { id } = await lockedBucket(h, '2468'), spent = h.countSpends();
    const answers = await Promise.all(Array.from({ length: n }, (_, i) => unlock(h, id, String(1000 + i))));
    const count = c => answers.filter(a => a.body?.code === c).length;
    assert.equal(spent(), 5, 'tries spent, so codes checked');
    assert.equal(count('WRONG_CODE'), 4); assert.equal(count('ALBUM_LOCKED_OUT') + count('BUSY'), n - 4, 'the rest: locked out, or busy while the lockout is seconds old');
    assert.ok(count('ALBUM_LOCKED_OUT') >= 1, 'the fifth wrong code itself');
    assert.deepEqual([h.tries(id).failed, h.tries(id).lockouts, h.tries(id).lockedUntil], [0, 1, START + 15 * MIN]);
    assert.equal(h.budget().spent.length, 5);
  });
}
test('parallel guesses on five buckets never pass the daily budget', async () => {
  const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) }), spent = h.countSpends();
  const ids = []; for (let i = 0; i < 5; i++) ids.push((await lockedBucket(h, '2468')).id);
  const answers = await Promise.all(ids.flatMap(id => Array.from({ length: 10 }, (_, i) => unlock(h, id, String(1000 + i)))));
  assert.equal(spent(), 20); assert.equal(h.budget().spent.length, 20);
  assert.ok(answers.every(a => [403, 429, 503].includes(a.status)), JSON.stringify(answers.map(a => a.status)));
});

// ---------- unlock token checks ----------
test('unlock tokens from another bucket, another account, an old version or past their hour are refused', async () => {
  const h = lockHarness(), one = await lockedBucket(h, '1111'), two = await lockedBucket(h, '2222');
  const gate = (id, unlockToken, token = 'customer-token') => h.call('GET', `/b/${id}/photos`, { token, unlock: unlockToken });
  assert.equal((await gate(one.id, one.token)).status, 200);
  assert.equal((await gate(two.id, one.token)).body.code, 'ALBUM_LOCKED', 'wrong bucket');
  assert.equal((await gate(one.id, one.token, 'other-token')).body.code, 'ALBUM_LOCKED', 'wrong account');
  assert.equal((await gate(one.id, one.token, 'admin-token')).body.code, 'STAFF_NO_PHOTOS', 'wrong account (admin)');
  assert.equal((await gate(one.id, one.token.slice(0, -3) + 'abc')).status, 423, 'tampered');
  assert.equal((await gate(one.id, one.guest.token)).status, 423, 'a guest token is not an unlock token');
  assert.equal((await h.call('GET', `/b/${one.id}/photos`, { token: one.token })).status, 401, 'an unlock token is not a sign-in');
  h.tick(60 * MIN - 1); assert.equal((await gate(one.id, one.token)).status, 200);
  h.tick(1); assert.equal((await gate(one.id, one.token)).status, 423, 'expired after 60 minutes');
  const fresh = (await unlock(h, one.id, '1111')).body.unlockToken;
  assert.equal((await gate(one.id, fresh)).status, 200);
  await h.call('POST', `/b/${one.id}/lock/change`, { token: 'customer-token', body: { code: '1111', newCode: '3333' } });
  assert.equal((await gate(one.id, fresh)).status, 423, 'old version');
});

// ---------- gated and open routes ----------
test('every photo route is 423 without a token and works with one; other routes stay open', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468');
  const p1 = await photo(h, id, guest, 'p1'), p2 = await photo(h, id, guest, 'p2'); await photo(h, id, guest, 'p3');
  await backUp(h, p1.imageKey); await backUp(h, p2.imageKey);
  const key = (await unlock(h, id, '2468')).body.unlockToken;
  const gated = [
    ['GET', '/photos', 'customer-token', 200], ['GET', '/photos/p3/url', 'customer-token', 200], ['GET', '/photos/p3/url?kind=thumb', 'customer-token', 200],
    ['GET', '/photos/missing/url', 'customer-token', 404], // without a token, a 423 hides whether the photo exists
    ['DELETE', '/photos/p1', 'customer-token', 204],
  ];
  for (const [method, route, token, status] of gated) {
    const [path, kind] = route.split('?kind='), query = kind ? { kind } : undefined;
    const locked = await h.call(method, `/b/${id}${path}`, { token, query });
    assert.deepEqual([locked.status, locked.body.code], [423, 'ALBUM_LOCKED'], `${method} ${route} ${token}`);
    assert.ok(locked.body.error);
    assert.equal((await h.call(method, `/b/${id}${path}`, { token, query, unlock: 'u.garbage.sig' })).status, 423);
    const open = await h.call(method, `/b/${id}${path}`, { token, query, unlock: key });
    assert.equal(open.status, status, `${method} ${route} ${token}: ${JSON.stringify(open.body)}`);
  }
  assert.equal(h.dynamo.dump().filter(i => i.pk === `BUCKET#${id}` && i.sk.startsWith('DELETED#')).length, 1, 'only the unlocked owner delete happened');
  // Not gated: bucket view, details, pause, backups counts, redrive, owner list, owners, freeze, size, admin overview.
  const open = [
    ['GET', '', 'customer-token'], ['PATCH', '', 'customer-token', { name: 'Renamed', date: '2026-12-01', location: 'Amman' }], ['POST', '/pause', 'customer-token', { paused: false }],
    ['GET', '', 'admin-token'], ['GET', '/backups', 'admin-token'], ['POST', '/backups/redrive', 'admin-token', {}], ['POST', '/owners', 'admin-token', { uid: 'third-uid' }],
    ['DELETE', '/owners/third-uid', 'admin-token'], ['PUT', '/size', 'admin-token', { gb: 20 }], ['POST', '/freeze', 'admin-token', { frozen: false }],
  ];
  for (const [method, path, token, body] of open) {
    const r = await h.call(method, `/b/${id}${path}`, { token, body });
    assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(r.body)}`);
    if (r.body.locked !== undefined) assert.equal(r.body.locked, true);
  }
  const list = await h.call('GET', '/owner/list', { token: 'customer-token' });
  assert.deepEqual([list.body.items.find(b => b.id === id).locked, list.body.items.find(b => b.id === id).canUnlock], [true, true]);
  assert.equal((await h.call('GET', '/admin/backups', { token: 'admin-token' })).status, 200);
});
test('redrive cursors are opaque: no photo ids or times, and bound to the bucket', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468'), other = await lockedBucket(h, '1111');
  for (const pid of ['secret-a', 'secret-b', 'secret-c']) await photo(h, id, guest, pid);
  const first = await h.call('POST', `/b/${id}/backups/redrive`, { token: 'admin-token', body: { limit: 2 } });
  assert.equal(first.body.queued, 2); assert.match(first.body.nextCursor, /^c\.[\w-]+$/);
  const decoded = Buffer.from(first.body.nextCursor.slice(2), 'base64url').toString('latin1');
  assert.ok(!/secret|PHOTO|pending|180000/.test(decoded), decoded);
  const second = await h.call('POST', `/b/${id}/backups/redrive`, { token: 'admin-token', body: { limit: 2, cursor: first.body.nextCursor } });
  assert.deepEqual([second.body.queued, second.body.nextCursor], [1, null]);
  assert.equal(new Set(h.files.touched).size, 3, 'every photo once across the pages');
  assert.equal((await h.call('POST', `/b/${other.id}/backups/redrive`, { token: 'admin-token', body: { cursor: first.body.nextCursor } })).body.code, 'INVALID_CURSOR', 'not usable on another bucket');
  const plain = Buffer.from(JSON.stringify({ gsi2sk: 'pending#1#x', sk: 'PHOTO#x' })).toString('base64url');
  assert.equal((await h.call('POST', `/b/${id}/backups/redrive`, { token: 'admin-token', body: { cursor: plain } })).body.code, 'INVALID_CURSOR', 'a store cursor is refused');
});
test('deleted count is admin only, even while locked, and refused while frozen', async () => {
  const h = lockHarness(), id = (await h.createBucket({ owners: [CUSTOMER] })).body.id;
  const count = token => h.call('GET', `/b/${id}/deleted/count`, { token });
  const guest = (await h.call('POST', `/b/${id}/guest`)).body;
  for (const locked of [false, true]) {
    if (locked) assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } })).status, 200);
    const result = await count('admin-token');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { deleted: 0, restorable: 0 });
    for (const token of ['customer-token', guest.token]) assert.equal((await count(token)).status, 403);
  }
  await h.call('POST', `/b/${id}/freeze`, { token: 'admin-token', body: { frozen: true } });
  assert.equal((await count('admin-token')).body.code, 'BUCKET_FROZEN');
});

test('restore-all: an admin brings back every deleted photo while locked, sees only counts, and a repeat restores nothing', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468'), key = (await unlock(h, id, '2468')).body.unlockToken;
  const shots = []; for (let i = 0; i < 55; i++) shots.push(await photo(h, id, guest, `x${i}`));
  for (const s of shots.slice(0, 53)) await backUp(h, s.imageKey); // two have no backup yet
  for (const s of shots) assert.equal((await h.call('DELETE', `/b/${id}/photos/${s.deletedId.split('.')[0]}`, { token: 'customer-token', unlock: key })).status, 204);
  assert.equal((await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'customer-token', body: {} })).body.code, 'ADMIN_ONLY');
  assert.equal((await h.call('POST', `/b/${id}/deleted/restore-all`, { token: guest.token, body: {} })).status, 403);
  const count = async () => (await h.call('GET', `/b/${id}/deleted/count`, { token: 'admin-token' })).body;
  assert.deepEqual(await count(), { deleted: 55, restorable: 55 });
  let restored = 0, skipped = 0, cursor, calls = 0;
  do {
    const r = await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: cursor ? { cursor } : {} });
    assert.equal(r.status, 200, JSON.stringify(r.body)); calls += 1;
    assert.deepEqual(Object.keys(r.body).sort(), ['nextCursor', 'restored', 'skipped'], 'counts only');
    assert.ok(r.body.restored + r.body.skipped <= 50);
    restored += r.body.restored; skipped += r.body.skipped; cursor = r.body.nextCursor;
    if (cursor) assert.match(cursor, /^c\./);
  } while (cursor);
  assert.deepEqual([restored, skipped, calls], [55, 0, 2], 'originals are available before backup');
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: key, query: { limit: '200' } })).body.items.length, 55);
  assert.deepEqual(await count(), { deleted: 0, restorable: 0 });
  // A repeat brings nothing back twice.
  const again = await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: {} });
  assert.deepEqual([again.body.restored, again.body.skipped], [0, 0]);
  assert.equal((await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: { cursor: 'nonsense' } })).body.code, 'INVALID_CURSOR');
});
test('restore-all respects the quota: photos that do not fit are skipped and stay deleted', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468'), key = (await unlock(h, id, '2468')).body.unlockToken;
  const p = await photo(h, id, guest, 'q1'); await backUp(h, p.imageKey);
  await h.call('DELETE', `/b/${id}/photos/q1`, { token: 'customer-token', unlock: key });
  for (const s of h.dynamo.dump().filter(i => i.pk === `BUCKET#${id}` && i.sk.startsWith('COUNTER#'))) h.dynamo.put({ ...s, bytes: (s.bytes || 0) + s.free, free: 0 });
  const r = await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: {} });
  assert.deepEqual([r.body.restored, r.body.skipped], [0, 1]);
  assert.ok(h.files.current(p.imageKey)); assert.equal(await h.store.getPhoto(id, 'q1'), undefined);
});
test('guests are never asked for the code and never see the lock', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468');
  await photo(h, id, guest, 'g1'); await photo(h, id, guest, 'g2');
  const mine = await h.call('GET', `/b/${id}/photos`, { token: guest.token });
  assert.equal(mine.status, 200); assert.equal(mine.body.items.length, 2);
  assert.equal((await h.call('GET', `/b/${id}/photos/g1/url`, { token: guest.token })).status, 200);
  assert.equal((await h.call('DELETE', `/b/${id}/photos/g1`, { token: guest.token })).status, 204);
  const pub = await h.call('GET', `/b/${id}/public`);
  assert.equal(pub.status, 200); assert.deepEqual([pub.body.locked, pub.body.lockedOutUntil, pub.body.canUnlock], [undefined, undefined, undefined]);
  assert.equal((await h.call('POST', `/b/${id}/guest`)).status, 200);
  assert.equal((await unlock(h, id, '2468', guest.token)).body.code, 'HOST_ONLY');
});
test('bucket deletion and its sweeps remove the lock and every try counter with everything else', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  await wrong(h, id, 2); await wrong(h, id, 1, 'other-token');
  assert.ok(h.tries(id) && h.tries(id, 'other-uid'));
  await h.call('POST', `/b/${id}/freeze`, { token: 'admin-token', body: { frozen: true } });
  assert.equal((await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: {} })).body.code, 'BUCKET_FROZEN', 'restore-all waits for the bucket to be unfrozen');
  assert.equal((await unlock(h, id, '2468')).body.code, 'BUCKET_FROZEN');
  assert.equal((await h.call('DELETE', `/b/${id}`, { token: 'admin-token', query: { confirm: id } })).status, 202, 'no code needed to delete a bucket');
  h.tick(3 * DAY);
  await createAdminSweep({ store: h.store, files: h.files, now: h.now })({});
  assert.equal(h.dynamo.dump().filter(i => i.pk === `BUCKET#${id}`).length, 0, 'META, lock and LOCKTRY items all gone');
  const demo = (await h.createBucket({ demo: true, gb: undefined })).body.id;
  assert.equal((await h.call('POST', `/b/${demo}/lock`, { token: 'customer-token', body: { code: '1234' } })).status, 200);
  await wrong(h, demo, 1);
  h.tick(DAY);
  assert.equal((await createDemoSweep({ store: h.store, files: h.files, now: h.now })({})).purged, 1);
  assert.equal(h.dynamo.dump().filter(i => i.pk === `BUCKET#${demo}`).length, 0);
});

// ---------- races and ambiguous writes ----------
test('lock writes never overwrite each other: a change racing an unlock leaves one consistent lock', async () => {
  const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) }), { id } = await lockedBucket(h, '2468');
  const [changed, opened] = await Promise.all([
    h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '1357' } }),
    unlock(h, id, '2468', 'other-token'),
  ]);
  assert.equal(changed.status, 200);
  assert.ok([200, 403].includes(opened.status), JSON.stringify(opened.body));
  assert.equal(h.lock(id).version, START + 1); assert.equal(await checkCode('1357', h.lock(id).hash), true);
  if (opened.status === 200) assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'other-token', unlock: opened.body.unlockToken })).status, 423, 'a token for the old code is dead');
  const both = await Promise.all([0, 1].map(() => h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '1357' } })));
  assert.ok(both.some(r => r.status === 200) && both.every(r => r.status === 200 || r.body.code === 'NOT_LOCKED'), JSON.stringify(both.map(r => r.body)));
  assert.equal(h.lock(id), undefined);
});
test('a change or remove whose write landed but answered an error is reported as done', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  // The table applies the write, then the answer is lost: the store's retry then fails its condition.
  const send = h.dynamo.send.bind(h.dynamo); let lose = null;
  h.dynamo.send = async command => {
    const out = await send(command);
    if (lose && command.input.UpdateExpression?.includes(lose)) { lose = null; throw Object.assign(new Error('lost'), { name: 'InternalServerError' }); }
    return out;
  };
  lose = '#lock.#hash';
  const changed = await h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '1357' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: changed.body.unlockToken })).status, 200, 'the token matches the stored code');
  lose = 'REMOVE #lock';
  const removed = await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '1357' } });
  assert.deepEqual([removed.status, removed.body], [200, { locked: false }]); assert.equal(h.lock(id), undefined);
});

// ---------- fix round 2 ----------
const retryBusy = async work => { for (let i = 0; i < 200; i++) { const r = await work(); if (r.status !== 503) return r; await new Promise(done => setTimeout(done, 1 + Math.random() * 5)); } throw new Error('still busy'); };
test('only owners listed when the code was set may use it: one added later gets 403, spends nothing, and is recorded', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  assert.deepEqual(Object.keys(h.lock(id).owners).sort(), [CUSTOMER, 'other-uid']);
  assert.equal((await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } })).status, 200);
  assert.deepEqual(h.lock(id).events, [{ type: 'owner-added-after-lock', uid: 'third-uid', at: START }]);
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  assert.equal(h.lock(id).events.length, 1, 'adding an existing owner again records nothing');
  const view = (await h.call('GET', `/b/${id}`, { token: 'third-token' })).body;
  assert.deepEqual([view.locked, view.canUnlock, view.lockedOutUntil], [true, false, null]);
  for (const action of ['/unlock', '/change', '/remove']) {
    const r = await h.call('POST', `/b/${id}/lock${action}`, { token: 'third-token', body: { code: '2468', newCode: '1111' } });
    assert.deepEqual([r.status, r.body.code], [403, 'OWNER_ONLY'], action);
  }
  assert.equal(h.tries(id, 'third-uid'), undefined); assert.equal(h.budget('third-uid'), undefined); assert.equal(h.ceiling(id), undefined, 'no try spent anywhere');
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'third-token' })).status, 423);
  // An admin cannot sneak an account in between reading the owners and setting: the store refuses it, also directly.
  assert.equal((await h.store.spendLockTry(id, 'third-uid', { now: h.now(), maxTries: 5, lockoutFor: lockoutMs, daily: 20, shared: 10, dayMs: DAY, freshMs: FRESH }).catch(e => e)).reason, 'notEligible');
  // Setting the code again takes a fresh list, and then they may use it.
  await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '2468' } });
  await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } });
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'third-token' })).body.canUnlock, true);
  assert.equal((await unlock(h, id, '2468', 'third-token')).status, 200);
});
test('an owner removed from the bucket loses the code, and being added again does not bring it back', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  assert.equal((await unlock(h, id, '2468', 'other-token')).status, 200);
  await h.call('DELETE', `/b/${id}/owners/other-uid`, { token: 'admin-token' });
  assert.equal(h.lock(id).owners['other-uid'], undefined);
  assert.equal((await unlock(h, id, '2468', 'other-token')).body.code, 'NOT_AN_OWNER');
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'other-uid' } });
  assert.equal((await unlock(h, id, '2468', 'other-token')).body.code, 'OWNER_ONLY');
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'other-token' })).body.canUnlock, false);
  assert.deepEqual(h.lock(id).events.map(e => [e.type, e.uid]), [['owner-added-after-lock', 'other-uid']]);
  // Removing an owner of an album with no code still works as before.
  const plain = (await h.createBucket({ owners: [CUSTOMER, 'other-uid'] })).body.id;
  assert.equal((await h.call('DELETE', `/b/${plain}/owners/other-uid`, { token: 'admin-token' })).status, 200);
});
test('a code set while an owner is being added or removed lists exactly the owners at that moment', async () => {
  const h = lockHarness(), id = (await h.createBucket({ owners: [CUSTOMER, 'other-uid'] })).body.id;
  // META changes between the handler reading the owners and setting the code: the set reads again.
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.input.UpdateExpression === 'SET #lock = :lock') { once = false; await h.store.removeOwner(id, 'other-uid', h.now() + 1); }
    return send(command);
  };
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } })).status, 200);
  assert.deepEqual(Object.keys(h.lock(id).owners), [CUSTOMER]);
});
test('a bucket takes at most 10 wrong codes a day from all accounts but the one that set it; success never resets that', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid', 'third-uid', 'fourth-uid']);
  await wrong(h, id, 5, 'other-token');
  assert.equal((await unlock(h, id, '2468', 'other-token')).status, 503, 'fresh lockout'); h.tick(FRESH);
  assert.equal((await unlock(h, id, '2468', 'third-token')).status, 200, 'a right code from another account');
  await wrong(h, id, 4, 'third-token');
  assert.equal((await unlock(h, id, '2468', 'third-token')).status, 200, 'resets third\'s own counter only');
  assert.equal(h.ceiling(id).spent.length, 9, 'success gave back only its own entries');
  let r = await unlock(h, id, '0000', 'third-token'); // tenth
  assert.deepEqual([r.status, r.body.triesLeft], [403, 0]);
  h.tick(FRESH);
  for (const token of ['third-token', 'fourth-token']) {
    r = await unlock(h, id, '2468', token);
    assert.deepEqual([r.status, r.body.code], [429, 'ALBUM_LOCKED_OUT'], token); assert.equal(r.body.lockedOutUntil, START + DAY);
  }
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'fourth-token' })).body.lockedOutUntil, START + DAY);
  // The account that set the code is limited only by its own counters, and its tries never fill the ceiling.
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.lockedOutUntil, null);
  await wrong(h, id, 3); assert.equal((await unlock(h, id, '2468')).status, 200);
  assert.equal(h.ceiling(id).spent.length, 10);
  assert.equal((await unlock(h, id, '2468', 'fourth-token')).body.code, 'ALBUM_LOCKED_OUT', 'the setter\'s success reset nothing');
  h.tick(DAY - FRESH);
  assert.equal((await unlock(h, id, '2468', 'fourth-token')).status, 200, 'a day after the first wrong code');
});
test('a right code gives back only its own entry: right codes elsewhere never refund earlier wrong codes', async () => {
  const h = lockHarness(), x = await lockedBucket(h, '1111'), y = await lockedBucket(h, '2222');
  await wrong(h, y.id, 4);
  assert.equal(h.budget().spent.length, 4);
  for (let i = 0; i < 5; i++) assert.equal((await unlock(h, x.id, '1111')).status, 200);
  await h.call('POST', `/b/${x.id}/lock/change`, { token: 'customer-token', body: { code: '1111', newCode: '1111' } });
  await h.call('POST', `/b/${x.id}/lock/remove`, { token: 'customer-token', body: { code: '1111' } });
  assert.equal(h.budget().spent.length, 4, 'still the four wrong codes on Y');
  assert.equal(h.tries(y.id).failed, 4);
});
test('a code changed between reading the lock and spending the try is caught by the version check in the try', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468'), newer = await hashCode('1357');
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.constructor.name === 'TransactWriteCommand') { once = false; const meta = h.meta(id); h.dynamo.put({ ...meta, lock: { ...meta.lock, hash: newer, version: meta.lock.version + 1 } }); }
    return send(command);
  };
  const r = await unlock(h, id, '2468');
  assert.deepEqual([r.status, r.body.code], [403, 'WRONG_CODE'], 'the old code is checked against the new hash, not the one read before');
});
test('30 parallel right codes from one account are never told to wait', async () => {
  const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) }), { id } = await lockedBucket(h, '2468');
  const answers = await Promise.all(Array.from({ length: 30 }, () => retryBusy(() => unlock(h, id, '2468'))));
  assert.deepEqual([...new Set(answers.map(a => a.status))], [200], JSON.stringify(answers.map(a => a.body.code)));
  assert.equal(h.budget().spent.length, 0); assert.equal(h.tries(id), undefined);
});
test('a change that lost to another change is LOCK_CHANGED, even with the same new code, and the try is given back', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468'), theirs = await hashCode('1357');
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.input.UpdateExpression?.startsWith('SET #lock.#hash')) { once = false; const meta = h.meta(id); h.dynamo.put({ ...meta, lock: { ...meta.lock, hash: theirs, version: meta.lock.version + 1 } }); }
    return send(command);
  };
  const r = await h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '1357' } });
  assert.deepEqual([r.status, r.body.code], [409, 'LOCK_CHANGED']);
  assert.equal(h.lock(id).hash, theirs, 'the other change stands');
  assert.equal(h.budget().spent.length, 0, 'the old code was right: its try is given back'); assert.equal(h.tries(id), undefined);
});
test('restore-all stops after about 20 seconds and returns a cursor for the rest', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468'), key = (await unlock(h, id, '2468')).body.unlockToken;
  for (let i = 0; i < 10; i++) { const s = await photo(h, id, guest, `t${i}`); await backUp(h, s.imageKey); await h.call('DELETE', `/b/${id}/photos/t${i}`, { token: 'customer-token', unlock: key }); }
  const restore = h.store.restorePhoto; h.store.restorePhoto = async args => { h.tick(3000); return restore(args); };
  const first = await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: {} });
  assert.deepEqual([first.body.restored, first.body.skipped], [7, 0]); assert.ok(first.body.nextCursor);
  const rest = await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: { cursor: first.body.nextCursor } });
  assert.deepEqual([rest.body.restored, rest.body.skipped, rest.body.nextCursor], [3, 0, null]);
});
test('restore-all on a frozen bucket is refused before any backup is copied', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468'), key = (await unlock(h, id, '2468')).body.unlockToken;
  const p = await photo(h, id, guest, 'f1'); await backUp(h, p.imageKey);
  await h.call('DELETE', `/b/${id}/photos/f1`, { token: 'customer-token', unlock: key });
  await h.call('POST', `/b/${id}/freeze`, { token: 'admin-token', body: { frozen: true } });
  const versions = () => h.files.photos.get(p.imageKey).length, before = versions();
  for (let i = 0; i < 3; i++) assert.deepEqual(Object.values((await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: {} })).body).slice(1), ['BUCKET_FROZEN']);
  assert.equal(versions(), before, 'no S3 copy');
  await h.call('POST', `/b/${id}/freeze`, { token: 'admin-token', body: { frozen: false } });
  assert.equal((await h.call('POST', `/b/${id}/deleted/restore-all`, { token: 'admin-token', body: {} })).body.restored, 1);
});

// ---------- fix round 3 ----------
const refundUpdate = '#spent = :s';
test('L1: an unlock token from before an owner was removed is dead after they are added again', async () => {
  const h = lockHarness(), { id, token } = await lockedBucket(h, '2468');
  const old = (await unlock(h, id, '2468', 'other-token')).body.unlockToken;
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'other-token', unlock: old })).status, 200);
  await h.call('DELETE', `/b/${id}/owners/other-uid`, { token: 'admin-token' });
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'other-uid' } });
  for (const [method, path] of [['GET', '/photos'], ['GET', '/photos/p1/url'], ['DELETE', '/photos/p1'], ['GET', '/deleted']]) {
    const r = await h.call(method, `/b/${id}${path}`, { token: 'other-token', unlock: old });
    assert.deepEqual([r.status, r.body.code], [423, 'ALBUM_LOCKED'], `${method} ${path}: the token outlived the right to the code`);
  }
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: token })).status, 200, 'owners still on the snapshot keep their tokens');
});
test('L2: a lock written before lock.owners existed lets its setter, and only its setter, use the code', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  const meta = h.meta(id), { owners, events, eventSeq, ...legacy } = meta.lock;
  h.dynamo.put({ ...meta, lock: { ...legacy, lastLockout: { uid: 'other-uid', at: START } } }); // as ff24cb8 wrote it
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.canUnlock, true);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'other-token' })).body.canUnlock, false);
  const opened = await unlock(h, id, '2468');
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: opened.body.unlockToken })).status, 200);
  assert.equal((await unlock(h, id, '2468', 'other-token')).body.code, 'OWNER_ONLY');
  assert.equal(h.tries(id, 'other-uid'), undefined); assert.equal(h.budget('other-uid'), undefined);
  // The setter's lockout is recorded on the old lock too.
  assert.equal((await wrong(h, id, 5)).body.code, 'ALBUM_LOCKED_OUT');
  assert.deepEqual(h.lock(id).events, [{ type: 'lockout', uid: CUSTOMER, at: START }]);
  h.tick(15 * MIN);
  const changed = await h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '1357' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  // Removing the setter from the bucket takes the right away for good, as with a new lock.
  await h.call('DELETE', `/b/${id}/owners/${CUSTOMER}`, { token: 'admin-token' });
  assert.deepEqual(h.lock(id).owners, {});
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: CUSTOMER } });
  assert.equal((await unlock(h, id, '1357')).body.code, 'OWNER_ONLY');
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: changed.body.unlockToken })).status, 423);
});
test('L2: removing a co-owner from an old lock keeps the setter', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  const meta = h.meta(id), { owners, events, eventSeq, ...legacy } = meta.lock;
  h.dynamo.put({ ...meta, lock: legacy });
  assert.equal((await h.call('DELETE', `/b/${id}/owners/other-uid`, { token: 'admin-token' })).status, 200);
  assert.deepEqual(Object.keys(h.lock(id).owners), [CUSTOMER]);
  assert.equal((await unlock(h, id, '2468')).status, 200);
});
test('L3: an owner removed in the same millisecond as the code is set is never on lock.owners', async () => {
  const h = lockHarness(), id = (await h.createBucket({ owners: [CUSTOMER, 'other-uid', 'third-uid'] })).body.id;
  await h.store.removeOwner(id, 'third-uid', h.now()); assert.equal(h.meta(id).ownersRev, 1, 'every owner change moves ownersRev');
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.input.UpdateExpression === 'SET #lock = :lock') { once = false; await h.store.removeOwner(id, 'other-uid', h.now()); }
    return send(command);
  };
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } })).status, 200);
  assert.deepEqual(Object.keys(h.lock(id).owners), [CUSTOMER], 'the clock did not move, so updatedAt could not tell');
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'other-uid' } });
  assert.equal((await unlock(h, id, '2468', 'other-token')).body.code, 'OWNER_ONLY');
});
test('L3: an owner added in the same millisecond as the code is set is on lock.owners', async () => {
  const h = lockHarness(), id = (await h.createBucket({ owners: [CUSTOMER, 'third-uid'] })).body.id;
  await h.store.removeOwner(id, 'third-uid', h.now()); assert.equal(h.meta(id).ownersRev, 1);
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.input.UpdateExpression === 'SET #lock = :lock') { once = false; await h.store.addOwner(id, h.meta(id), 'other-uid', h.now()); }
    return send(command);
  };
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } })).status, 200);
  assert.deepEqual(Object.keys(h.lock(id).owners).sort(), [CUSTOMER, 'other-uid']);
  assert.equal((await unlock(h, id, '2468', 'other-token')).status, 200);
});
test('L3: owner changes racing a set never leave lock.owners holding someone who is not an owner', async () => {
  const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) });
  for (let round = 0; round < 15; round++) {
    const id = (await h.createBucket({ owners: [CUSTOMER, 'other-uid'] })).body.id;
    const [set] = await Promise.all([
      h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } }),
      h.store.removeOwner(id, 'other-uid', h.now()),
      h.store.addOwner(id, h.meta(id), 'third-uid', h.now()),
    ]);
    assert.ok([200, 409].includes(set.status), JSON.stringify(set.body));
    const meta = h.meta(id);
    for (const uid of Object.keys(meta.lock?.owners || {})) assert.ok(meta.owners.has(uid), `round ${round}: ${uid} holds the code but is not an owner`);
    if (meta.lock) assert.ok(meta.lock.owners['third-uid'] !== undefined || meta.lock.events.some(e => e.uid === 'third-uid'), 'third is on the snapshot, or recorded as added after it');
  }
});
test('L4: a refund that keeps losing its condition is logged, with the bucket id and nothing secret', async t => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  const warn = t.mock.method(console, 'warn', () => {});
  const send = h.dynamo.send.bind(h.dynamo);
  h.dynamo.send = async command => {
    if (command.input.UpdateExpression?.includes(refundUpdate)) throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' });
    return send(command);
  };
  assert.equal((await unlock(h, id, '2468', 'other-token')).status, 200, 'the unlock itself still works');
  const lines = warn.mock.calls.map(c => c.arguments.join(' '));
  assert.equal(lines.length, 2, lines.join('\n'));
  const parsed = lines.map(l => JSON.parse(l));
  assert.deepEqual(parsed.map(p => p.counter).sort(), ['budget', 'ceiling']);
  for (const p of parsed) { assert.equal(p.bucketId, id); assert.equal(p.albumLockRefundGaveUp, true); }
  const entry = h.budget('other-uid').spent[0];
  for (const line of lines) for (const s of ['2468', 'scrypt', entry, entry.slice(13), h.lock(id).hash, 'other-uid', email]) assert.ok(!line.includes(s), `log carries ${s}`);
  assert.equal(h.budget('other-uid').spent.length, 1, 'the entry stays: the safe direction');
});
test('L5: lock.events keeps only the last 20, in order', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  for (let i = 0; i < 25; i++) {
    h.tick(1);
    await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
    await h.call('DELETE', `/b/${id}/owners/third-uid`, { token: 'admin-token' });
  }
  const lock = h.lock(id);
  assert.equal(lock.events.length, 20); assert.equal(lock.eventSeq, 25);
  assert.deepEqual(lock.events.map(e => e.at), Array.from({ length: 20 }, (_, i) => START + 6 + i), 'the oldest five dropped');
  await wrong(h, id, 5);
  assert.equal(h.lock(id).events.length, 20); assert.equal(h.lock(id).events.at(-1).type, 'lockout'); assert.equal(h.lock(id).eventSeq, 26);
});
test('L5: events written at the same time are all kept', async () => {
  const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) }), { id } = await lockedBucket(h, '2468');
  const added = Array.from({ length: 8 }, (_, i) => `late-${i}`);
  await Promise.all([
    ...added.map(uid => h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid } })),
    (async () => { for (let i = 0; i < 5; i++) await retryBusy(() => unlock(h, id, '0000', 'other-token')); })(),
  ]);
  const lock = h.lock(id);
  assert.deepEqual(lock.events.filter(e => e.type === 'owner-added-after-lock').map(e => e.uid).sort(), added);
  assert.deepEqual(lock.events.filter(e => e.type === 'lockout').map(e => e.uid), ['other-uid']);
  assert.equal(lock.eventSeq, 9); assert.equal(lock.events.length, 9);
});
test('L5: an owner removed between the try\'s read and its transaction spends nothing', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.constructor.name === 'TransactWriteCommand') { once = false; await h.store.removeOwner(id, 'other-uid', h.now()); await h.store.addOwner(id, h.meta(id), 'other-uid', h.now()); }
    return send(command);
  };
  const r = await unlock(h, id, '2468', 'other-token');
  assert.deepEqual([r.status, r.body.code], [403, 'OWNER_ONLY']);
  assert.equal(h.tries(id, 'other-uid'), undefined); assert.equal(h.budget('other-uid'), undefined);
});
test('L2: on an old lock, a setter removed between the try\'s read and its transaction spends nothing', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  const meta = h.meta(id), { owners, events, eventSeq, ...legacy } = meta.lock;
  h.dynamo.put({ ...meta, lock: legacy });
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.constructor.name === 'TransactWriteCommand') { once = false; await h.store.removeOwner(id, CUSTOMER, h.now()); await h.store.addOwner(id, h.meta(id), CUSTOMER, h.now()); }
    return send(command);
  };
  const r = await unlock(h, id, '2468');
  assert.deepEqual([r.status, r.body.code], [403, 'OWNER_ONLY']);
  assert.equal(h.tries(id), undefined); assert.equal(h.budget(), undefined);
});

// ---------- fix round 4 ----------
// Runs `meanwhile` once, just before the first owner-removal write is sent, so that write was planned on stale META.
const beforeRemoval = (h, meanwhile) => {
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.input.TransactItems?.[0]?.Update?.UpdateExpression?.startsWith('DELETE #owners')) { once = false; await meanwhile(); }
    return send(command);
  };
};
const legacyLock = async (h, owners) => {
  const { id } = await lockedBucket(h, '2468', owners);
  const meta = h.meta(id), { owners: _o, events, eventSeq, ...legacy } = meta.lock;
  h.dynamo.put({ ...meta, lock: legacy });
  return id;
};
test('L-a: on an old lock, a co-owner removal planned before the setter\'s removal never writes the setter back', async () => {
  const h = lockHarness(), id = await legacyLock(h, [CUSTOMER, 'other-uid', 'third-uid']);
  beforeRemoval(h, () => h.store.removeOwner(id, CUSTOMER, h.now()));
  await h.store.removeOwner(id, 'other-uid', h.now()); // planned as { setter } kept, lands after the setter's removal wrote {}
  assert.deepEqual(h.lock(id).owners, {}, 'the setter stays off the list');
  assert.deepEqual([...h.meta(id).owners], ['third-uid']);
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: CUSTOMER } });
  assert.equal((await unlock(h, id, '2468')).body.code, 'OWNER_ONLY', 'the removed setter does not get the code back when re-added');
  assert.equal(h.budget(), undefined);
});
test('L-a: on an old lock, a removal planned before the code was removed still lands, and writes no lock', async () => {
  const h = lockHarness(), id = await legacyLock(h, [CUSTOMER, 'other-uid']);
  beforeRemoval(h, () => h.store.removeLock(id, h.lock(id), CUSTOMER));
  await h.store.removeOwner(id, 'other-uid', h.now());
  assert.equal(h.lock(id), undefined, 'no lock map written back');
  assert.deepEqual([...h.meta(id).owners], [CUSTOMER]);
});
test('L-a: setter and co-owner removed in parallel on an old lock, over many rounds, leave nobody holding the code', async () => {
  for (let round = 0; round < 20; round++) {
    const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 4 }) }), id = await legacyLock(h, [CUSTOMER, 'other-uid', 'third-uid']);
    await Promise.all([h.store.removeOwner(id, CUSTOMER, h.now()), h.store.removeOwner(id, 'other-uid', h.now())]);
    assert.deepEqual(h.lock(id).owners, {}, `round ${round}`);
  }
});

for (const action of ['remove', 'change']) {
  for (const legacy of [false, true]) {
    test(`F0: ${action} rejects a ${legacy ? 'legacy non-setter' : 'removed owner'} after proof`, async () => {
      const h = lockHarness();
      const id = legacy ? await legacyLock(h, [CUSTOMER, 'other-uid']) : (await lockedBucket(h)).id;
      const original = h.lock(id), send = h.dynamo.send.bind(h.dynamo);
      let raced = false;
      h.dynamo.send = async command => {
        const update = command.input.UpdateExpression;
        if (!raced && (update === 'REMOVE #lock' || update?.startsWith('SET #lock.#hash'))) {
          raced = true;
          if (legacy) {
            // Same version, but the caller is no longer the legacy setter.
            h.dynamo.put({ ...h.meta(id), lock: { ...original, setBy: 'other-uid' } });
          } else {
            await h.store.removeOwner(id, 'other-uid', h.now());
          }
        }
        return send(command);
      };
      const r = await h.call('POST', `/b/${id}/lock/${action}`, {
        token: legacy ? 'customer-token' : 'other-token', body: { code: '2468', newCode: '1357' },
      });
      assert.ok(raced);
      assert.deepEqual([r.status, r.body.code], [409, 'LOCK_CHANGED']);
      assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'admin-token' })).status, 403);
      assert.equal(h.lock(id).hash, original.hash);
      assert.equal(h.lock(id).version, original.version);
    });
  }
}

test('staff have counts and blind restore only on customer albums with or without a code', async () => {
  const h = lockHarness(), { id, guest, token } = await lockedBucket(h);
  const p = await photo(h, id, guest);
  await backUp(h, p.imageKey);
  const admin = { token: 'admin-token', unlock: token };
  for (const locked of [true, false]) {
    if (!locked) await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '2468' } });
    const view = (await h.call('GET', `/b/${id}`, admin)).body;
    assert.equal(view.locked, locked);
    assert.equal(view.photoCount, 1);
    assert.ok(view.usedBytes > 0);
    assert.doesNotMatch(JSON.stringify(view), /Amelia|contributorId|uploadId|thumbnail|imageKey/);
    for (const [method, path] of [['GET','photos'], ['GET','photos/p1/url'], ['DELETE','photos/p1'], ['POST','photos/p1/commit'], ['POST','uploads'], ['GET','deleted'], ['POST',`deleted/${p.deletedId}/restore`]]) {
      const r = await h.call(method, `/b/${id}/${path}`, admin);
      assert.deepEqual([r.status, r.body.code, r.body.error], [403, 'STAFF_NO_PHOTOS', 'QD staff cannot open customer photos.'], path);
    }
    assert.equal((await h.call('DELETE', `/b/${id}/photos/p1`, { token: 'customer-token', unlock: token })).status, 204);
    assert.deepEqual((await h.call('POST', `/b/${id}/deleted/restore-all`, admin)).body, { restored: 1, skipped: 0, nextCursor: null });
  }
});

test('deleted count stops at the time budget without exposing the continuation key', async () => {
  const h = lockHarness(), id = (await h.createBucket({ owners: [CUSTOMER] })).body.id;
  let calls = 0;
  h.store.deletedCounts = async (bid, cursor) => {
    assert.equal(bid, id);
    assert.equal(cursor, calls ? 'internal' : undefined);
    calls++;
    h.tick(11000);
    return { deleted: 5, restorable: 3, nextCursor: 'internal' };
  };
  const result = await h.call('GET', `/b/${id}/deleted/count`, { token: 'admin-token' });
  assert.deepEqual(result.body, { deleted: 10, restorable: 6, partial: true });
  assert.equal(calls, 2);
});

test('undo invalidates a working unlock token and preserves the code, holder list, tries and paused state', async () => {
  const h = lockHarness(), { id, token } = await lockedBucket(h), path = '/b/' + id;
  const staff = { token: 'admin-token' }, owner = { token: 'customer-token', unlock: token };
  assert.equal((await h.call('GET', path + '/photos', owner)).status, 200);
  await wrong(h, id, 1);
  const before = h.tries(id), holders = h.lock(id).owners;
  await h.call('POST', path + '/pause', { ...staff, body: { paused: true } });
  assert.equal((await h.call('DELETE', path, { ...staff, query: { confirm: id } })).status, 202);
  assert.equal((await h.call('POST', path + '/lock/unlock', { ...owner, body: { code: '2468' } })).status, 404);
  assert.equal((await h.call('POST', path + '/undo-delete', staff)).status, 204);
  assert.deepEqual(h.tries(id), before);
  assert.deepEqual(h.lock(id).owners, holders);
  assert.equal((await h.store.readCounters(id)).state, 'paused');
  assert.equal((await h.call('GET', path + '/photos', owner)).status, 423);
  assert.equal((await unlock(h, id, '2468')).status, 200);
});
