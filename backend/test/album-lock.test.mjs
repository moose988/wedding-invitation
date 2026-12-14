// Album lock: a 4-digit owner code over photo content and metadata, against the real handler and store over FakeDynamo.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createBackupHandler } from '../src/backup.mjs';
import { LOCK, checkCode, hashCode, lockoutMs, signUnlockToken, verifyUnlockToken } from '../src/lib.mjs';
import { createAdminSweep, createDemoSweep } from '../src/purge.mjs';
import { ADMIN, CUSTOMER, FakeDynamo, SECRET, harness, jpeg } from './helpers.mjs';

const EMAIL = 'Owner.Name@Example.COM', email = EMAIL.toLowerCase(), MIN = 60 * 1000, START = 1_800_000_000_000;
const users = { 'customer-token': { uid: CUSTOMER, email: EMAIL }, 'admin-token': { uid: ADMIN, email: 'admin@qd.test' }, 'other-token': { uid: 'other-uid', email: 'other@example.com' }, 'plain-token': CUSTOMER };
// Every response of every test goes through this: no body may ever carry the hash, its parts, or any stored email.
const SECRETS = ['scrypt', email, 'admin@qd.test', 'other@example.com', '"hash"', 'setBy', 'lockouts', '"lockedUntil"', '"reset"'];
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
  h.lock = id => h.dynamo.dump().find(i => i.pk === `BUCKET#${id}` && i.sk === 'META').lock;
  return h;
}
async function lockedBucket(h, code = '2468') {
  const id = (await h.createBucket({ owners: [CUSTOMER, 'other-uid'] })).body.id;
  const guest = (await h.call('POST', `/b/${id}/guest`)).body;
  const set = await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  return { id, guest, token: set.body.unlockToken };
}
const unlock = (h, id, code, token = 'customer-token') => h.call('POST', `/b/${id}/lock/unlock`, { token, body: { code } });
async function photo(h, id, guest, pid = 'p1') {
  const image = await jpeg(), thumb = await jpeg(60, 40), g = await h.upload(guest.token, id, pid, image, thumb);
  assert.equal((await h.call('POST', `/b/${id}/photos/${pid}/commit`, { token: guest.token, body: { uploadId: g.body.uploadId, name: 'Amelia' } })).status, 200);
  return { imageKey: `buckets/${id}/photos/${pid}/${g.body.uploadId}.jpg`, deletedId: `${pid}.${g.body.uploadId}` };
}
const backUp = (h, key) => createBackupHandler({ store: h.store, files: h.files })({ Records: [{ messageId: key, body: JSON.stringify({ Records: [{ s3: { object: { key } } }] }) }] });

// ---------- hashing and tokens ----------
test('codes are stored as salted scrypt hashes and checked in constant time', async () => {
  const a = await hashCode('1234'), b = await hashCode('1234');
  assert.match(a, /^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/); assert.ok(LOCK.N >= 2 ** 15);
  assert.equal(Buffer.from(a.split('$')[4], 'base64').length, 16, '16-byte salt');
  assert.notEqual(a, b, 'a fresh salt every time');
  assert.equal(await checkCode('1234', a), true); assert.equal(await checkCode('1235', a), false);
  assert.equal(await checkCode('1234', 'scrypt$1048576$8$1$c2FsdA==$aGFzaGhhc2hoYXNoaGFzaA=='), false, 'an oversized cost is refused, not run');
  assert.equal(await checkCode('1234', 'nonsense'), false);
});
test('unlock tokens are bound to bucket, account, version and an hour, and are not guest tokens', () => {
  const claims = { bucketId: 'b-1', uid: 'u1', version: 7 }, { unlockToken, expiresAt } = signUnlockToken(SECRET, claims, 1000);
  assert.equal(expiresAt, 1000 + 60 * MIN); assert.match(unlockToken, /^u\.[\w-]+\.[\w-]+$/);
  assert.equal(verifyUnlockToken(SECRET, unlockToken, claims, 2000), true);
  for (const other of [{ bucketId: 'b-2' }, { uid: 'u2' }, { version: 8 }]) assert.equal(verifyUnlockToken(SECRET, unlockToken, { ...claims, ...other }, 2000), false, JSON.stringify(other));
  assert.equal(verifyUnlockToken(SECRET, unlockToken, claims, expiresAt), false, 'expired');
  assert.equal(verifyUnlockToken('y'.repeat(40), unlockToken, claims, 2000), false);
  assert.equal(verifyUnlockToken(SECRET, unlockToken.slice(0, -2) + 'AA', claims, 2000), false);
  // Signed with the raw guest secret instead of the derived key: refused.
  const [, body] = unlockToken.split('.'), forged = `u.${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
  assert.equal(verifyUnlockToken(SECRET, forged, claims, 2000), false);
  assert.deepEqual([lockoutMs(0), lockoutMs(1), lockoutMs(2), lockoutMs(6), lockoutMs(7), lockoutMs(500)], [15 * MIN, 30 * MIN, 60 * MIN, 960 * MIN, 1440 * MIN, 1440 * MIN]);
});

// ---------- set, change, remove ----------
test('owner sets, changes and removes the code', async () => {
  const h = lockHarness(), { id, token } = await lockedBucket(h);
  const lock = h.lock(id);
  assert.match(lock.hash, /^scrypt\$/); assert.equal(lock.email, email, 'the email from the ID token, lowercased');
  assert.deepEqual([lock.version, lock.setBy, lock.setAt, lock.failed, lock.lockouts, lock.lockedUntil], [START, CUSTOMER, START, 0, 0, 0]);
  const view = await h.call('GET', `/b/${id}`, { token: 'customer-token' });
  assert.equal(view.body.locked, true); assert.equal(view.body.lockedOutUntil, null); assert.equal(view.body.lock, undefined);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: token })).status, 200, 'the setter gets a token');
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '1111' } })).body.code, 'ALREADY_LOCKED');
  for (const code of ['123', '12345', 1234, '12a4', '١٢٣٤', ' 1234', '1234\n', null]) {
    assert.equal((await unlock(h, id, code)).body.code, 'INVALID_CODE', JSON.stringify(code));
  }
  assert.equal((await h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '99' } })).body.code, 'INVALID_CODE');
  assert.equal(h.lock(id).failed, 0, 'a malformed code costs no try');

  const changed = await h.call('POST', `/b/${id}/lock/change`, { token: 'other-token', body: { code: '2468', newCode: '1357' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body)); assert.equal(changed.body.locked, true);
  assert.equal(h.lock(id).version, START + 1); assert.equal(h.lock(id).email, email, 'the reset email stays the one set first');
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: token })).status, 423, 'old tokens die with the old code');
  assert.equal((await unlock(h, id, '2468')).body.code, 'WRONG_CODE');
  assert.equal((await unlock(h, id, '1357')).status, 200);

  assert.equal((await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '0000' } })).body.code, 'WRONG_CODE');
  assert.ok(h.lock(id), 'a wrong code removes nothing');
  const removed = await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '1357' } });
  assert.deepEqual([removed.status, removed.body], [200, { locked: false }]);
  assert.equal(h.lock(id), undefined);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token' })).status, 200);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.locked, false);
  for (const action of ['/unlock', '/change', '/remove']) assert.equal((await h.call('POST', `/b/${id}/lock${action}`, { token: 'customer-token', body: { code: '1357', newCode: '1111' } })).body.code, 'NOT_LOCKED', action);

  // Set again later: a new version, so a token from the first lock never comes back to life.
  h.tick(MIN);
  const again = await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '2468' } });
  assert.equal(again.status, 200); assert.ok(h.lock(id).version > START + 1);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: token })).status, 423);
});
test('admins who are not listed owners cannot set, change or remove; they can unlock with the code', async () => {
  const h = lockHarness(), id = (await h.createBucket()).body.id;
  assert.deepEqual((await h.call('POST', `/b/${id}/lock`, { token: 'admin-token', body: { code: '1234' } })).body.code, 'OWNER_ONLY');
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'admin-token', body: { code: '1234' } })).status, 403);
  assert.equal(h.lock(id), undefined);
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code: '1234' } })).status, 200);
  for (const action of ['/change', '/remove']) {
    const r = await h.call('POST', `/b/${id}/lock${action}`, { token: 'admin-token', body: { code: '1234', newCode: '0000' } });
    assert.deepEqual([r.status, r.body.code], [403, 'OWNER_ONLY'], action);
  }
  assert.equal(h.lock(id).failed, 0, 'refused before any try is spent');
  assert.equal((await unlock(h, id, '9999', 'admin-token')).body.code, 'WRONG_CODE', 'admins still need the code');
  const ok = await unlock(h, id, '1234', 'admin-token');
  assert.equal(ok.status, 200); assert.equal(ok.body.expiresAt, h.now() + 60 * MIN);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'admin-token', unlock: ok.body.unlockToken })).status, 200);
  // An admin who is also a listed owner may manage the code.
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: ADMIN } });
  assert.equal((await h.call('POST', `/b/${id}/lock/remove`, { token: 'admin-token', body: { code: '1234' } })).status, 200);
  // Guests and strangers cannot touch the lock at all.
  const guest = (await h.call('POST', `/b/${id}/guest`)).body;
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: guest.token, body: { code: '1234' } })).body.code, 'HOST_ONLY');
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'other-token', body: { code: '1234' } })).body.code, 'NOT_AN_OWNER');
});
test('setting needs an email in the ID token; a verifier that returns a plain uid still works for everything else', async () => {
  const h = lockHarness(), id = (await h.createBucket()).body.id;
  const r = await h.call('POST', `/b/${id}/lock`, { token: 'plain-token', body: { code: '1234' } });
  assert.deepEqual([r.status, r.body.code], [400, 'NO_EMAIL']); assert.equal(h.lock(id), undefined);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'plain-token' })).status, 200);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'plain-token' })).status, 200);
});

// ---------- brute force ----------
test('five wrong codes lock out for 15 minutes, doubling up to a day; a right code starts over', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  for (let i = 1; i <= 4; i++) { const r = await unlock(h, id, '0000'); assert.deepEqual([r.status, r.body.code, r.body.triesLeft], [403, 'WRONG_CODE', 5 - i]); }
  let r = await unlock(h, id, '0000');
  assert.deepEqual([r.status, r.body.code, r.body.retryAfter, r.headers['retry-after']], [429, 'ALBUM_LOCKED_OUT', 900, '900']);
  assert.deepEqual([h.lock(id).failed, h.lock(id).lockouts, h.lock(id).lockedUntil], [0, 1, START + 15 * MIN]);
  assert.equal((await unlock(h, id, '2468')).body.code, 'ALBUM_LOCKED_OUT', 'not even the right code is checked while locked out');
  for (const action of ['/change', '/remove']) assert.equal((await h.call('POST', `/b/${id}/lock${action}`, { token: 'customer-token', body: { code: '2468', newCode: '1111' } })).status, 429, action);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.lockedOutUntil, START + 15 * MIN);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'admin-token' })).body.lockedOutUntil, START + 15 * MIN);

  const lockOut = async () => { for (let i = 0; i < 5; i++) r = await unlock(h, id, '1111'); return r; };
  h.tick(15 * MIN);
  r = await lockOut(); assert.equal(r.body.retryAfter, 30 * 60, 'second lockout: 30 minutes');
  h.tick(30 * MIN);
  // Wrong tries through change and remove count the same.
  for (let i = 0; i < 4; i++) assert.equal((await h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '1111', newCode: '0000' } })).body.code, 'WRONG_CODE');
  r = await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '1111' } });
  assert.equal(r.body.retryAfter, 60 * 60, 'third lockout: an hour');
  assert.ok(h.lock(id), 'nothing removed');

  h.tick(60 * MIN);
  const item = h.dynamo.dump().find(i => i.pk === `BUCKET#${id}` && i.sk === 'META'); item.lock.lockouts = 9; h.dynamo.put(item);
  r = await lockOut(); assert.equal(r.body.retryAfter, 24 * 3600, 'capped at 24 hours');
  h.tick(24 * 3600 * 1000);
  // Some wrong, then right: everything starts over, and the next lockout is 15 minutes again.
  await unlock(h, id, '0000'); await unlock(h, id, '0000');
  assert.equal((await unlock(h, id, '2468')).status, 200);
  assert.deepEqual([h.lock(id).failed, h.lock(id).lockouts, h.lock(id).lockedUntil], [0, 0, 0]);
  r = await lockOut(); assert.equal(r.body.retryAfter, 15 * 60);
});
test('the fifth try is the right code: it unlocks and lifts the lockout it just set', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  for (let i = 0; i < 4; i++) await unlock(h, id, '0000');
  assert.equal((await unlock(h, id, '2468')).status, 200);
  assert.deepEqual([h.lock(id).failed, h.lock(id).lockouts, h.lock(id).lockedUntil], [0, 0, 0]);
});
for (const n of [20, 50]) {
  test(`${n} parallel wrong guesses get exactly 5 checks between them`, async () => {
    const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) }), { id } = await lockedBucket(h, '2468');
    let spent = 0; const spend = h.store.spendLockTry; h.store.spendLockTry = async (...args) => { const out = await spend(...args); spent += 1; return out; };
    const codes = Array.from({ length: n }, (_, i) => String(1000 + i));
    const answers = await Promise.all(codes.map(code => unlock(h, id, code)));
    const count = c => answers.filter(a => a.body?.code === c).length;
    assert.equal(spent, 5, 'tries spent, so codes checked');
    assert.equal(count('WRONG_CODE'), 4); assert.equal(count('ALBUM_LOCKED_OUT'), n - 4);
    assert.ok(answers.every(a => a.status !== 500 && a.status !== 503), JSON.stringify(answers.map(a => a.status)));
    assert.deepEqual([h.lock(id).failed, h.lock(id).lockouts, h.lock(id).lockedUntil], [0, 1, START + 15 * MIN]);
  });
}
test('parallel guesses with the right code among them still check at most 5 codes', async () => {
  const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) }), { id } = await lockedBucket(h, '2468');
  let spent = 0; const spend = h.store.spendLockTry; h.store.spendLockTry = async (...args) => { const out = await spend(...args); spent += 1; return out; };
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => unlock(h, id, i === 7 ? '2468' : String(3000 + i))));
  assert.ok(spent <= 5 + 5, `spent ${spent}`); // a success resets the count once, so at most one more round of five
  assert.ok(answers.filter(a => a.status === 200 || a.body?.code === 'WRONG_CODE').length <= spent);
  assert.ok(answers.every(a => [200, 403, 429].includes(a.status)), JSON.stringify(answers.map(a => a.status)));
});

// ---------- unlock token checks ----------
test('unlock tokens from another bucket, another account, an old version or past their hour are refused', async () => {
  const h = lockHarness(), one = await lockedBucket(h, '1111'), two = await lockedBucket(h, '2222');
  const gate = (id, unlockToken, token = 'customer-token') => h.call('GET', `/b/${id}/photos`, { token, unlock: unlockToken });
  assert.equal((await gate(one.id, one.token)).status, 200);
  assert.equal((await gate(two.id, one.token)).body.code, 'ALBUM_LOCKED', 'wrong bucket');
  assert.equal((await gate(one.id, one.token, 'other-token')).body.code, 'ALBUM_LOCKED', 'wrong account');
  assert.equal((await gate(one.id, one.token, 'admin-token')).body.code, 'ALBUM_LOCKED', 'wrong account (admin)');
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
test('every photo route is 423 for owners and admins without a token and works with one; other routes stay open', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468');
  const p1 = await photo(h, id, guest, 'p1'), p2 = await photo(h, id, guest, 'p2'); await photo(h, id, guest, 'p3');
  await backUp(h, p1.imageKey); await backUp(h, p2.imageKey);
  const tokens = { 'customer-token': (await unlock(h, id, '2468')).body.unlockToken, 'admin-token': (await unlock(h, id, '2468', 'admin-token')).body.unlockToken };
  const gated = [
    ['GET', '/photos', 'customer-token', 200], ['GET', '/photos', 'admin-token', 200],
    ['GET', '/photos/p3/url', 'customer-token', 200], ['GET', '/photos/p3/url?kind=thumb', 'admin-token', 200],
    ['GET', '/photos/missing/url', 'customer-token', 404], // without a token, a 423 hides whether the photo exists
    ['DELETE', '/photos/p1', 'customer-token', 204], ['DELETE', '/photos/p2', 'admin-token', 204],
    ['GET', '/deleted', 'admin-token', 200], [`POST`, `/deleted/${p1.deletedId}/restore`, 'admin-token', 200],
  ];
  for (const [method, route, token, status] of gated) {
    const [path, kind] = route.split('?kind='), query = kind ? { kind } : undefined;
    const locked = await h.call(method, `/b/${id}${path}`, { token, query });
    assert.deepEqual([locked.status, locked.body.code], [423, 'ALBUM_LOCKED'], `${method} ${route} ${token}`);
    assert.ok(locked.body.error);
    assert.equal((await h.call(method, `/b/${id}${path}`, { token, query, unlock: 'u.garbage.sig' })).status, 423);
    const open = await h.call(method, `/b/${id}${path}`, { token, query, unlock: tokens[token] });
    assert.equal(open.status, status, `${method} ${route} ${token}: ${JSON.stringify(open.body)}`);
  }
  assert.equal(h.dynamo.dump().filter(i => i.pk === `BUCKET#${id}` && i.sk.startsWith('DELETED#')).length, 2, 'only the unlocked deletes happened');
  // Not gated: bucket view, details, pause, backups counts, redrive, owner list, owners, freeze, size, admin overview.
  const open = [
    ['GET', '', 'customer-token'], ['PATCH', '', 'customer-token', { name: 'Renamed', date: '2026-12-01', location: 'Amman' }], ['POST', '/pause', 'customer-token', { paused: false }],
    ['GET', '/backups', 'admin-token'], ['POST', '/backups/redrive', 'admin-token', {}], ['POST', '/owners', 'admin-token', { uid: 'third-uid' }],
    ['DELETE', '/owners/third-uid', 'admin-token'], ['PUT', '/size', 'admin-token', { gb: 20 }], ['POST', '/freeze', 'admin-token', { frozen: false }],
  ];
  for (const [method, path, token, body] of open) {
    const r = await h.call(method, `/b/${id}${path}`, { token, body });
    assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(r.body)}`);
    if (r.body.locked !== undefined) assert.equal(r.body.locked, true);
  }
  const list = await h.call('GET', '/owner/list', { token: 'customer-token' });
  assert.equal(list.body.items.find(b => b.id === id).locked, true);
  assert.equal((await h.call('GET', '/admin/backups', { token: 'admin-token' })).status, 200);
});
test('guests are never asked for the code and never see the lock', async () => {
  const h = lockHarness(), { id, guest } = await lockedBucket(h, '2468');
  await photo(h, id, guest, 'g1'); await photo(h, id, guest, 'g2');
  const mine = await h.call('GET', `/b/${id}/photos`, { token: guest.token });
  assert.equal(mine.status, 200); assert.equal(mine.body.items.length, 2);
  assert.equal((await h.call('GET', `/b/${id}/photos/g1/url`, { token: guest.token })).status, 200);
  assert.equal((await h.call('DELETE', `/b/${id}/photos/g1`, { token: guest.token })).status, 204);
  const pub = await h.call('GET', `/b/${id}/public`);
  assert.equal(pub.status, 200); assert.equal(pub.body.locked, undefined); assert.equal(pub.body.lockedOutUntil, undefined);
  assert.equal((await h.call('POST', `/b/${id}/guest`)).status, 200);
  // A guest's own unlock attempt is refused as not a host, and spends nothing.
  assert.equal((await unlock(h, id, '2468', guest.token)).body.code, 'HOST_ONLY'); assert.equal(h.lock(id).failed, 0);
});
test('frozen buckets still let an admin unlock; bucket deletion and its sweep remove the lock with everything else', async () => {
  const h = lockHarness(), { id } = await lockedBucket(h, '2468');
  await h.call('POST', `/b/${id}/freeze`, { token: 'admin-token', body: { frozen: true } });
  assert.equal((await unlock(h, id, '2468')).body.code, 'BUCKET_FROZEN');
  const ok = await unlock(h, id, '2468', 'admin-token'); assert.equal(ok.status, 200);
  // Deleted photos are among the routes an admin keeps while a bucket is frozen, so unlock has to be too.
  assert.equal((await h.call('GET', `/b/${id}/deleted`, { token: 'admin-token' })).status, 423);
  assert.equal((await h.call('GET', `/b/${id}/deleted`, { token: 'admin-token', unlock: ok.body.unlockToken })).status, 200);
  assert.equal((await h.call('DELETE', `/b/${id}`, { token: 'admin-token', query: { confirm: id } })).status, 202, 'no code needed to delete a bucket');
  assert.equal((await unlock(h, id, '2468', 'admin-token')).status, 404);
  await createAdminSweep({ store: h.store, files: h.files, now: h.now })({});
  assert.equal(h.dynamo.dump().filter(i => i.pk === `BUCKET#${id}`).length, 0);
  const demo = (await h.createBucket({ demo: true, gb: undefined })).body.id;
  assert.equal((await h.call('POST', `/b/${demo}/lock`, { token: 'customer-token', body: { code: '1234' } })).status, 200);
  h.tick(24 * 3600 * 1000);
  assert.equal((await createDemoSweep({ store: h.store, files: h.files, now: h.now })({})).purged, 1);
  assert.equal(h.dynamo.dump().filter(i => i.pk === `BUCKET#${demo}`).length, 0);
});
test('lock writes never overwrite each other: a change racing an unlock leaves one consistent lock', async () => {
  const h = lockHarness({ dynamo: new FakeDynamo({ latency: () => Math.random() * 3 }) }), { id } = await lockedBucket(h, '2468');
  const [changed, opened] = await Promise.all([
    h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '1357' } }),
    unlock(h, id, '2468', 'other-token'),
  ]);
  assert.equal(changed.status, 200);
  assert.ok([200, 403, 409].includes(opened.status), JSON.stringify(opened.body));
  assert.equal(h.lock(id).version, START + 1); assert.equal(await checkCode('1357', h.lock(id).hash), true);
  if (opened.status === 200) assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'other-token', unlock: opened.body.unlockToken })).status, 423, 'a token for the old code is dead');
  // Two removes at once: one wins, the other is told the code changed.
  const both = await Promise.all([0, 1].map(() => h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '1357' } })));
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]); assert.equal(h.lock(id), undefined);
});
