import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// adapter-api.js reads location at import time and uses fetch and sessionStorage, so give Node minimal stand-ins.
const store = new Map();
globalThis.location = { hostname: 'app.example.test' };
globalThis.sessionStorage = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
const calls = []; let script = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body });
  const next = script.shift(); assert.ok(next, `unexpected request ${url}`);
  return new Response(next.status === 204 ? null : JSON.stringify(next.body ?? {}), { status: next.status, headers: { 'content-type': 'application/json', ...(next.headers || {}) } });
};
const { ownerAdapterApi, unlockTokenFor } = await import('../photo-bucket/adapter-api.js');
const owner = ownerAdapterApi({ getIdToken: async () => 'firebase-token' });
const ID = 'abcd1234'; // validId shape is checked below; fall back to whatever validId accepts
const { validId } = await import('../photo-bucket/links.js');
const bucketId = (() => { for (const c of ['abcdefgh2345', 'bkt_abcdef123456', 'abcd1234abcd', ID]) { try { return validId(c); } catch { /* try next */ } } throw new Error('no valid id sample'); })();
const reset = steps => { calls.length = 0; script = steps; };
const key = `photo-bucket:unlock:${bucketId}`;

test('unlock stores the token for this bucket in sessionStorage only, and later owner calls send x-album-unlock', async () => {
  store.clear(); const exp = Date.now() + 3_600_000;
  reset([{ status: 200, body: { unlockToken: 'u.tok', expiresAt: exp } }, { status: 200, body: { items: [], nextCursor: null } }]);
  await owner.unlock(bucketId, '1234');
  assert.deepEqual(JSON.parse(calls[0].body), { code: '1234' });
  assert.match(calls[0].url, new RegExp(`/b/${bucketId}/lock/unlock$`));
  assert.equal(calls[0].headers['x-album-unlock'], undefined);
  assert.equal(JSON.parse(store.get(key)).token, 'u.tok');
  assert.ok(![...store.values()].some(v => v.includes('1234')), 'the code is never stored');
  await owner.photosPage(bucketId);
  assert.equal(calls[1].headers['x-album-unlock'], 'u.tok');
  assert.equal(calls[1].headers.authorization, 'Bearer firebase-token');
});

test('a token for another bucket is not sent, and an expired token is dropped', async () => {
  store.clear();
  store.set(key, JSON.stringify({ token: 'old', expiresAt: Date.now() - 1 }));
  assert.equal(unlockTokenFor(bucketId), null);
  assert.equal(store.has(key), false);
  store.set(key, JSON.stringify({ token: 'mine', expiresAt: Date.now() + 60_000 }));
  assert.equal(unlockTokenFor('otherbucket'), null);
  assert.equal(unlockTokenFor(bucketId), 'mine');
});

test('423 ALBUM_LOCKED drops the token and is surfaced with its code, without a retry', async () => {
  store.set(key, JSON.stringify({ token: 'mine', expiresAt: Date.now() + 60_000 }));
  reset([{ status: 423, body: { error: 'Album is locked', code: 'ALBUM_LOCKED' } }]);
  await assert.rejects(owner.photosPage(bucketId), e => e.code === 'ALBUM_LOCKED' && e.status === 423 && !e.retryable);
  assert.equal(calls.length, 1);
  assert.equal(store.has(key), false);
});

test('403 WRONG_CODE carries triesLeft and is not retried', async () => {
  store.clear(); reset([{ status: 403, body: { error: 'Wrong code', code: 'WRONG_CODE', triesLeft: 3 } }]);
  await assert.rejects(owner.unlock(bucketId, '0000'), e => e.code === 'WRONG_CODE' && e.triesLeft === 3 && !e.retryable);
  assert.equal(calls.length, 1); assert.equal(store.size, 0);
});

test('429 ALBUM_LOCKED_OUT is never retried or waited on, and carries retryAfter (even a short one)', async () => {
  store.clear();
  reset([{ status: 429, headers: { 'retry-after': '5' }, body: { error: 'Too many wrong codes', code: 'ALBUM_LOCKED_OUT', retryAfter: 5, lockedOutUntil: Date.now() + 5000 } }]);
  const started = Date.now();
  await assert.rejects(owner.unlock(bucketId, '0000'), e => e.code === 'ALBUM_LOCKED_OUT' && e.retryAfter === 5 && !e.retryable);
  assert.equal(calls.length, 1); assert.ok(Date.now() - started < 1000, 'did not sleep for Retry-After');
});

test('ordinary 429 still waits and retries (existing behaviour kept)', async () => {
  store.clear(); reset([{ status: 429, headers: { 'retry-after': '1' }, body: { error: 'slow down', code: 'RATE_LIMITED' } }, { status: 200, body: { id: bucketId } }]);
  await owner.get(bucketId);
  assert.equal(calls.length, 2);
});

test('setLock and changeLock keep the returned token; removeLock drops it', async () => {
  store.clear(); const exp = Date.now() + 3_600_000;
  reset([{ status: 200, body: { locked: true, unlockToken: 'u.set', expiresAt: exp } }]);
  await owner.setLock(bucketId, '1234'); assert.equal(unlockTokenFor(bucketId), 'u.set');
  assert.match(calls[0].url, /\/lock$/);
  reset([{ status: 200, body: { locked: true, unlockToken: 'u.new', expiresAt: exp } }]);
  await owner.changeLock(bucketId, '1234', '5678'); assert.equal(unlockTokenFor(bucketId), 'u.new');
  assert.deepEqual(JSON.parse(calls[0].body), { code: '1234', newCode: '5678' }); assert.match(calls[0].url, /\/lock\/change$/);
  reset([{ status: 200, body: { locked: false } }]);
  await owner.removeLock(bucketId, '5678'); assert.equal(unlockTokenFor(bucketId), null);
  assert.match(calls[0].url, /\/lock\/remove$/);
});

test('passcode screen source: Forgot code shown when a reset callback is given, no storage or logging of digits, reduced motion respected', async () => {
  const src = await readFile(new URL('../photo-bucket/lock-screen.js', import.meta.url), 'utf8');
  // W5 replaced the build flag: the button is offered and reacts to RESET_DISABLED (see photo-bucket-album-privacy.test.mjs).
  assert.match(src, /id="forgotCodeButton"\$\{requestReset \? '' : ' hidden'\}/);
  assert.doesNotMatch(src, /console\.|localStorage\.setItem\([^)]*(digits|code)/);
  const css = await readFile(new URL('../photo-bucket/styles.css', import.meta.url), 'utf8');
  assert.match(css, /prefers-reduced-motion:no-preference\)\s*\{\s*\.pb-lock\.is-shaking/);
});

test('dev proxy forwards x-album-unlock; admins get a locked page, never the keypad', async () => {
  const dev = await readFile(new URL('../scripts/dev-server.mjs', import.meta.url), 'utf8');
  assert.match(dev, /"content-length", "x-album-unlock"/);
  const app = await readFile(new URL('../photo-bucket/app.js', import.meta.url), 'utf8');
  assert.match(app, /if \(bucket\.locked && !bucket\.canUnlock\) \{ showAdminLocked\(\); return; \}/);
  assert.match(app, /adapter\?\.clearPhotoCache\?\.\(\)/);
});
