// W5: album privacy settings, forgotten code by email, the reset page and the reset notice (frontend side).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const read = f => readFile(new URL(`../${f}`, import.meta.url), 'utf8');

// adapter-api.js reads location at import time and uses fetch and sessionStorage.
const session = new Map();
globalThis.location ||= { hostname: 'app.example.test' };
globalThis.sessionStorage ||= { getItem: k => session.has(k) ? session.get(k) : null, setItem: (k, v) => session.set(k, String(v)), removeItem: k => session.delete(k) };
const calls = []; let script = [];
const realFetch = globalThis.fetch;
const fakeFetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body });
  const next = script.shift(); assert.ok(next, `unexpected request ${url}`);
  return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: { 'content-type': 'application/json', ...(next.headers || {}) } });
};
const { ownerAdapterApi, unlockTokenFor } = await import('../photo-bucket/adapter-api.js');
const owner = ownerAdapterApi({ getIdToken: async () => 'firebase-token' });
const BUCKET = 'abcd1234abcd';
const TOKEN = 'A'.repeat(20) + '_-' + 'b'.repeat(21); // 43 base64url characters, like the real link token
const reset = steps => { calls.length = 0; script = steps; globalThis.fetch = fakeFetch; };
const copy = await import('../photo-bucket/album-lock-copy.js');

test('reset-request posts nothing but the bucket, and answers the masked address', async () => {
  reset([{ status: 202, body: { sentTo: 'c***@gmail.com', expiresInMinutes: 30 } }]);
  const r = await owner.resetRequest(BUCKET);
  assert.deepEqual(r, { sentTo: 'c***@gmail.com', expiresInMinutes: 30 });
  assert.match(calls[0].url, new RegExp(`/b/${BUCKET}/lock/reset-request$`));
  assert.equal(calls[0].method, 'POST'); assert.deepEqual(JSON.parse(calls[0].body), {});
});

test('RESET_RATE_LIMITED is final: never waited on or retried, even with a short Retry-After, and carries retryAfter', async () => {
  reset([{ status: 429, headers: { 'retry-after': '5' }, body: { error: 'x', code: 'RESET_RATE_LIMITED', retryAfter: 5 } }]);
  const started = Date.now();
  await assert.rejects(owner.resetRequest(BUCKET), e => e.code === 'RESET_RATE_LIMITED' && e.retryAfter === 5 && !e.retryable);
  assert.equal(calls.length, 1); assert.ok(Date.now() - started < 900, 'did not sleep');
});

test('RESET_DISABLED is final and not retried', async () => {
  reset([{ status: 503, body: { error: 'off', code: 'RESET_DISABLED' } }]);
  await assert.rejects(owner.resetRequest(BUCKET), e => e.code === 'RESET_DISABLED' && !e.retryable);
  assert.equal(calls.length, 1);
});

test('the reset token travels only in the POST body, never in the URL', async () => {
  reset([{ status: 200, body: { expiresAt: 1, ownersVersion: 3, owners: [] } }]);
  const preview = await owner.resetPreview(BUCKET, TOKEN);
  assert.equal(preview.ownersVersion, 3);
  assert.ok(!calls[0].url.includes(TOKEN)); assert.match(calls[0].url, /\/lock\/reset-preview$/);
  assert.deepEqual(JSON.parse(calls[0].body), { token: TOKEN });
  session.clear(); const exp = Date.now() + 3_600_000;
  reset([{ status: 200, body: { locked: true, unlockToken: 'u.reset', expiresAt: exp } }]);
  await owner.resetLock(BUCKET, TOKEN, '4321', 3);
  assert.ok(!calls[0].url.includes(TOKEN)); assert.match(calls[0].url, /\/lock\/reset$/);
  assert.deepEqual(JSON.parse(calls[0].body), { token: TOKEN, newCode: '4321', ownersVersion: 3 });
  assert.equal(unlockTokenFor(BUCKET), 'u.reset', 'the caller is unlocked for this tab');
  assert.ok(![...session.values()].some(v => v.includes(TOKEN) || v.includes('4321')), 'neither the link token nor the code is stored by the adapter');
});

test('OWNERS_CHANGED and RESET_LINK_INVALID come back with their codes and are not retried', async () => {
  reset([{ status: 409, body: { error: 'x', code: 'OWNERS_CHANGED' } }]);
  await assert.rejects(owner.resetLock(BUCKET, TOKEN, '1111', 0), e => e.code === 'OWNERS_CHANGED');
  reset([{ status: 400, body: { error: 'x', code: 'RESET_LINK_INVALID' } }]);
  await assert.rejects(owner.resetPreview(BUCKET, TOKEN), e => e.code === 'RESET_LINK_INVALID');
  assert.equal(calls.length, 1);
});

test('notice ack sends the notice time and returns the remaining notice', async () => {
  reset([{ status: 200, body: { resetNotice: null } }]);
  assert.deepEqual(await owner.ackNotice(BUCKET, 1700000000000), { resetNotice: null });
  assert.deepEqual(JSON.parse(calls[0].body), { at: 1700000000000 }); assert.match(calls[0].url, /\/lock\/notice\/ack$/);
  globalThis.fetch = realFetch;
});

test('every album code error has its own message in English and Arabic', () => {
  const codes = { WRONG_CODE: { triesLeft: 2 }, ALBUM_LOCKED_OUT: { retryAfter: 900 }, BUSY: {}, RATE_LIMITED: { retryAfter: 20 }, OWNER_ONLY: {}, NO_EMAIL: {}, CONFLICT: {}, ALREADY_LOCKED: {}, NOT_LOCKED: {}, LOCK_CHANGED: {}, INVALID_CODE: {}, NOT_AN_OWNER: {}, RESET_DISABLED: {}, RESET_RATE_LIMITED: { retryAfter: 1800 }, RESET_LINK_INVALID: {}, OWNERS_CHANGED: {}, INVALID_REQUEST: {}, ALBUM_LOCKED: {}, BUCKET_FROZEN: {} };
  for (const lang of ['en', 'ar']) {
    const seen = new Set();
    for (const [code, extra] of Object.entries(codes)) {
      const text = copy.lockErrorText({ code, ...extra }, lang);
      assert.ok(text && !seen.has(text), `${lang} ${code} has its own text`); seen.add(text);
      assert.notEqual(text, copy.lockErrorText({}, lang), `${lang} ${code} is not the generic text`);
    }
    assert.notEqual(copy.lockErrorText({ network: true }, lang), copy.lockErrorText({}, lang));
  }
  assert.equal(copy.lockErrorText({ code: 'WRONG_CODE', triesLeft: 2 }, 'en'), 'Wrong code, 2 tries left');
  assert.equal(copy.lockErrorText({ code: 'WRONG_CODE', triesLeft: 1 }, 'en'), 'Wrong code, 1 try left');
  assert.match(copy.lockErrorText({ code: 'WRONG_CODE', triesLeft: 0 }, 'en'), /No tries left/);
  assert.match(copy.lockErrorText({ code: 'ALBUM_LOCKED_OUT', retryAfter: 900 }, 'en'), /15 minutes/);
  assert.match(copy.lockErrorText({ code: 'RESET_RATE_LIMITED', retryAfter: 1800 }, 'en'), /30 minutes/);
  assert.match(copy.lockErrorText({ code: 'RESET_RATE_LIMITED', retryAfter: 1800 }, 'ar'), /\u206830\u2069 دقيقة/);
  assert.match(copy.lockErrorText({ code: 'RESET_DISABLED' }, 'en'), /QD support/);
  assert.match(copy.lockErrorText({ code: 'OWNER_ONLY' }, 'en', { action: 'set' }), /Only the album owner can set a code/);
});

test('the sent message never claims more than the backend knows', () => {
  assert.equal(copy.sentText('c***@gmail.com', 'en'), 'If this album has a code, we are sending a reset link to ⁦c***@gmail.com⁩. It works for 30 minutes. If it does not arrive in a few minutes, check spam or ask again.');
  assert.match(copy.sentText(null, 'en'), /^If this album has a code, we are sending a reset link to the email of the person who set it\./);
  assert.match(copy.sentText('c***@gmail.com', 'ar'), /نرسل.*غير المرغوب فيها/);
  for (const lang of ['en', 'ar']) for (const retryAfter of [0, 30])
    assert.doesNotMatch(copy.lockErrorText({ code: 'RESET_RATE_LIMITED', retryAfter }, lang), /was sent|أرسلنا/);
});

test('user facing copy has no dashes in either language', () => {
  const texts = copy.allCopyForLint();
  assert.ok(texts.length > 80);
  for (const text of texts) assert.doesNotMatch(text, /[-‐-―]/, text);
});

test('the reset notice names who reset it and when', () => {
  const at = Date.UTC(2026, 11, 14, 10);
  assert.match(copy.noticeText({ at, by: 'email' }, 'en'), /^Your album code was reset by email on 14 December 2026\./);
  assert.match(copy.noticeText({ at, by: 'support' }, 'en'), /^Your album code was reset by QD support on 14 December 2026\./);
  assert.match(copy.noticeText({ at, by: 'email' }, 'ar'), /عبر البريد/);
  assert.match(copy.noticeText({ at, by: 'support' }, 'ar'), /دعم QD/);
});

test('preview rows show masked emails only for you and the setter, the rest as counts and flags', () => {
  const owners = [{ you: true, setCode: false, hadCode: true, email: 'm***@example.com' }, { you: false, setCode: true, hadCode: true, email: 'c***@gmail.com' }, { you: false, setCode: false, hadCode: true, email: null }, { you: false, setCode: false, hadCode: false, email: null }, { you: false, setCode: false, hadCode: false, email: null }];
  const view = copy.previewView(owners, 'en');
  assert.deepEqual(view.rows.map(r => r.label), ['You (⁦m***@example.com⁩)', 'The owner who set the code (⁦c***@gmail.com⁩)', 'One other owner who already had the code', '2 owners who did not have the code before']);
  assert.equal(view.rows.at(-1).isNew, true);
  assert.match(view.warning, /2 owners did not have the code before/);
  const solo = copy.previewView([{ you: true, setCode: true, hadCode: true, email: 'c***@gmail.com' }], 'en');
  assert.deepEqual(solo.rows.map(r => r.label), ['You (⁦c***@gmail.com⁩)']);
  // An address that starts with an Arabic letter stays left to right (LRI), never reversed by the first strong letter.
  assert.equal(copy.previewView([{ you: true, setCode: true, hadCode: true, email: 'ع***@example.test' }], 'en').rows[0].label, 'You (⁦ع***@example.test⁩)'); assert.equal(solo.warning, '');
  assert.match(copy.previewView([{ you: true, setCode: false, hadCode: false, email: null }], 'en').rows[0].label, /^You$/);
});

test('the reset token is read from the fragment only, kept per tab and bucket for 30 minutes, then dropped', () => {
  assert.equal(copy.readResetFragment(`#token=${TOKEN}`), TOKEN);
  for (const bad of ['', '#', '#token=short', `#token=${TOKEN}x`, `#token=${TOKEN.slice(0, 42)}!`, '#guest=abc']) assert.equal(copy.readResetFragment(bad), null, bad);
  const store = new Map(), storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
  copy.saveResetToken(storage, BUCKET, TOKEN, 1000);
  assert.equal(copy.loadResetToken(storage, BUCKET, 1000 + 29 * 60_000), TOKEN);
  assert.equal(copy.loadResetToken(storage, 'otherbucket1', 2000), null, 'bound to the bucket');
  assert.equal(copy.loadResetToken(storage, BUCKET, 1000 + 31 * 60_000), null, 'expires with the link');
  assert.equal(store.size, 0, 'an expired token is removed');
  copy.saveResetToken(storage, BUCKET, TOKEN, 1000); copy.clearResetToken(storage); assert.equal(store.size, 0);
  assert.equal(copy.saveResetToken(storage, BUCKET, 'not-a-token', 1000), false);
});

test('settleWithin never lets a slow check hold the keypad (L7)', async () => {
  const { settleWithin } = copy;
  const started = Date.now();
  assert.equal(await settleWithin(new Promise(() => {}), 50, 0), 0);
  assert.ok(Date.now() - started < 500);
  assert.equal(await settleWithin(Promise.resolve(42), 50, 0), 42);
  assert.equal(await settleWithin(Promise.reject(new Error('x')), 50, 7), 7);
  assert.equal(await settleWithin(5, 50, 0), 5);
  const app = await read('photo-bucket/app.js');
  assert.match(app, /settleWithin\(lockedOutUntil, 3000, 0\)/);
});

test('the reset page: own file, module script only, no inline script, listed with the other pages', async () => {
  const html = await read('photo-bucket-reset.html');
  assert.match(html, /<script type="module" src="\.\/photo-bucket\/reset-page\.js"><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script (CSP script-src self)');
  assert.doesNotMatch(html, /\son[a-z]+=/i, 'no inline handlers');
  assert.match(html, /action-feedback\.js/); assert.match(html, /skeleton\.css/);
  assert.match(html, /name="referrer" content="no-referrer"/);
  const vercel = JSON.parse(await read('vercel.json'));
  assert.ok(vercel.rewrites.some(r => r.source === '/photo-bucket-reset' && r.destination === '/photo-bucket-reset.html'));
  assert.ok(vercel.redirects.some(r => r.source === '/photo-bucket-reset.html' && r.destination === '/photo-bucket-reset'));
  assert.ok(vercel.headers.some(h => h.source === '/photo-bucket-reset' && /no-store/.test(h.headers[0].value)));
  const page = await read('photo-bucket/reset-page.js');
  assert.doesNotMatch(page, /^import /m);
  assert.doesNotMatch(page, /console\./);
  assert.deepEqual([...page.matchAll(/localStorage\.setItem\(([^,]+),/g)].map(m => m[1]), ['LANG_KEY'], 'localStorage holds the language choice only');
  assert.match(page, /const LANG_KEY = 'photo-bucket:lang'/);
  // The fragment is read and stripped before anything else can run (sign in, network, other imports).
  assert.ok(page.indexOf('history.replaceState(') < page.indexOf('import('));
  // A second link opened in the same tab changes only the fragment: the page must start again and strip it.
  assert.match(page, /hashchange[\s\S]*stripFragment[\s\S]*location\.reload/);
});

test('signed-out reset links use customer login and return only to a local bucket', async () => {
  const { loginWithReturn, photoBucketReturn, setLoginPage } = await import('../photo-bucket/return-link.js?reset-test');
  const page = new URL('https://events.example.com/photo-bucket-reset.html?bucket=abc_123#private');
  const query = '?message=session-required&next=photo-bucket-reset.html%3Fbucket%3Dabc_123';
  assert.equal(loginWithReturn(page), './dashboard-login.html' + query);
  assert.equal(loginWithReturn(page, './customer-login.html'), './customer-login.html' + query);
  const source = await read('photo-bucket/reset-page.js');
  assert.match(source, /setLoginPage\('\.\/customer-login\.html'\)[\s\S]*requireOwnerSession\(/);
  setLoginPage('./customer-login.html');
  const login = new URL(loginWithReturn(page), page);
  assert.equal(login.pathname, '/customer-login.html');
  assert.equal(photoBucketReturn(login.searchParams.get('next'), login.href), './photo-bucket-reset.html?bucket=abc_123');
  assert.equal(photoBucketReturn('//evil.example/photo-bucket-reset.html?bucket=abc_123', login.href), '');
});

test('after sign in the login page may return to the reset page of one bucket, nothing else', async () => {
  const { photoBucketReturn } = await import('../photo-bucket/return-link.js');
  const base = 'https://events.example.com/dashboard-login.html';
  assert.equal(photoBucketReturn('photo-bucket-reset?bucket=abc_123', base), './photo-bucket-reset.html?bucket=abc_123');
  assert.equal(photoBucketReturn('/photo-bucket-reset.html?bucket=x', base), './photo-bucket-reset.html?bucket=x');
  assert.equal(photoBucketReturn('photo-bucket-reset-evil?bucket=x', base), '');
  assert.equal(photoBucketReturn('https://evil.example/photo-bucket-reset.html?bucket=x', base), '');
  assert.equal(photoBucketReturn('photo-bucket-reset.html?bucket=a%2Fb', base), '');
});

test('the keypad offers Forgot code by default and reacts to RESET_DISABLED instead of a build flag', async () => {
  const src = await read('photo-bucket/lock-screen.js');
  assert.doesNotMatch(src, /FORGOT_CODE_ENABLED|resetOff|reset-off/);
  assert.match(src, /RESET_DISABLED/);
  assert.match(src, /requestReset/);
  assert.doesNotMatch(src, /console\./);
});

test('local dev backend: emails are written to a local outbox (never sent), owners carry their email, template default stays off', async () => {
  const template = await readFile(new URL('../backend/template.yaml', import.meta.url), 'utf8');
  assert.match(template, /ForgotCodeEnabled:\n\s+Type: String\n\s+Default: 'false'/);
  const { createLocalBucketBackend, localOutboxMailer, API_PREFIX } = await import('../scripts/local-bucket-backend.mjs');
  const dir = await mkdtemp(path.join(tmpdir(), 'pb-local-mail-'));
  let origin, backend; const server = createServer((req, res) => backend.handle(req, res, new URL(req.url, origin)));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); origin = `http://127.0.0.1:${server.address().port}`;
  const tokens = {
    'admin-token': { uid: 'admin-uid', email: 'admin@example.test', session: { sid: 'test-sid', until: Math.floor(Date.now() / 1000) + 3600 } },
    'owner-token': { uid: 'owner-uid', email: 'Carol@Example.test' },
  };
  try {
    const mail = localOutboxMailer({ dir, origin });
    backend = await createLocalBucketBackend({ dir, origin, sweepEveryMs: 0, verifyOwner: async t => tokens[t], listAdminUids: async () => ['admin-uid'], mail });
    const api = async (method, p, token, body) => { const r = await realFetch(`${origin}${API_PREFIX}${p}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
    const id = (await api('POST', '/owner/create', 'admin-token', { name: 'Mail', date: '2027-01-01', location: 'Here', gb: 15, owners: ['owner-uid'] })).body.id;
    assert.equal((await api('POST', `/b/${id}/lock`, 'owner-token', { code: '1234' })).status, 200, 'set works: the owner has an email');
    const sent = await api('POST', `/b/${id}/lock/reset-request`, 'owner-token', {});
    assert.equal(sent.status, 202); assert.equal(sent.body.sentTo, 'c***@example.test');
    const [letter] = await mail.read();
    assert.equal(letter.to, 'carol@example.test');
    const link = new URL(letter.link);
    assert.equal(link.searchParams.get('emulator'), '1');
    assert.equal(link.origin, origin, 'the link opens the local dev server');
    assert.equal(link.pathname, '/photo-bucket-reset.html'); assert.equal(link.searchParams.get('bucket'), id);
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const preview = await api('POST', `/b/${id}/lock/reset-preview`, 'owner-token', { token });
    assert.equal(preview.status, 200);
    assert.equal((await api('POST', `/b/${id}/lock/reset`, 'owner-token', { token, newCode: '9876', ownersVersion: preview.body.ownersVersion })).status, 200);
    assert.equal((await api('POST', `/b/${id}/lock/unlock`, 'owner-token', { code: '9876' })).status, 200);
    const off = await createLocalBucketBackend({ dir, origin, sweepEveryMs: 0, verifyOwner: async t => tokens[t], listAdminUids: async () => ['admin-uid'] });
    assert.ok(off, 'without a mailer the backend still starts (reset then answers RESET_DISABLED)');
    off.close();
  } finally {
    await backend?.idle(); backend?.close(); await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Arabic isolates masked addresses, dates, times and numeric values', () => {
  const c = copy.words('ar'), at = Date.UTC(2026, 11, 14, 10), email = 'ع***@example.test';
  for (const text of [c.you(email), c.setter(email), copy.sentText(email, 'ar')])
    assert.ok(text.includes(`\u2066${email}\u2069`));
  for (const by of ['support', 'email'])
    assert.ok(copy.noticeText({ at, by }, 'ar').includes(`\u2068${copy.dateText(at, 'ar')}\u2069`));
  assert.ok(c.expires('12:34').includes('\u206812:34\u2069'));
  for (const text of [c.entered(2), c.wrong(2), c.newWarn(2), c.stepNew, c.sentUnknown, c.lockedOut('15:00')]) {
    assert.match(text, /\u2068[\d:]+\u2069/);
    assert.doesNotMatch(text.replace(/\u2068[\d:]+\u2069/g, ''), /\d/);
  }
});

test('reset token is consumed once after sign in', () => {
  copy.saveResetToken(sessionStorage, BUCKET, TOKEN);
  assert.equal(copy.takeResetToken(sessionStorage, BUCKET), TOKEN);
  assert.equal(copy.loadResetToken(sessionStorage, BUCKET), null);
});

function mockPage(t) {
  function element() {
    const nodes = {};
    return {
      children: [], dataset: {}, classList: { toggle() {}, add() {}, remove() {} },
      querySelector: key => nodes[key] ||= element(), querySelectorAll: () => [],
      append(child) { this.firstChild = child; }, addEventListener(type, fn) { this[type] = fn; },
      setAttribute() {}, removeAttribute() {}, focus() {}, closest() { return this; },
    };
  }
  const body = element();
  const doc = { body, documentElement: { lang: 'ar' }, createElement: element, getElementById: body.querySelector, addEventListener() {} };
  globalThis.document = doc;
  t.after(() => { delete globalThis.document; });
  return doc;
}

test('notice failures stay visible and retryable, and setting a code removes the prompt', async t => {
  const { mountAlbumPrivacy } = await import('../photo-bucket/album-privacy.js');
  const doc = mockPage(t), noticeSlot = doc.createElement(), panelSlot = doc.createElement();
  const bucket = { locked: false, resetNotice: { at: Date.now(), by: 'support' } };
  let failure;
  const adapter = { async ackNotice() { if (failure) throw failure; return { resetNotice: null }; } };
  const ui = mountAlbumPrivacy({ adapter, panelSlot, noticeSlot, getBucket: () => bucket });
  const banner = noticeSlot.firstChild, dismiss = () => banner.click({ target: banner.querySelector('#resetNoticeDismiss') });
  assert.match(banner.querySelector('#resetNoticeText').textContent, /ضع رمزا جديدا/);
  bucket.locked = true; ui.update();
  assert.doesNotMatch(banner.querySelector('#resetNoticeText').textContent, /ضع رمزا|لا يوجد رمز/);
  for (const code of ['INVALID_REQUEST', 'OWNER_ONLY', 'NOT_AN_OWNER']) {
    failure = { code }; await dismiss();
    assert.equal(banner.hidden, false);
    assert.equal(banner.querySelector('#resetNoticeError').textContent, copy.lockErrorText(failure, 'ar'));
  }
  failure = null; await dismiss(); assert.equal(banner.hidden, true);
});

test('switching keypad language translates the latest error after a wrong code', async t => {
  const { showPasscode } = await import('../photo-bucket/lock-screen.js');
  const doc = mockPage(t);
  let failure = { code: 'WRONG_CODE', triesLeft: 3 };
  void showPasscode({ photoCount: 17, unlock: async () => { throw failure; } });
  const screen = doc.body.firstChild;
  assert.match(screen.querySelector('#lockHint').textContent, /17.*صورة/);
  for (const error of [failure, { code: 'BUSY' }]) {
    failure = error;
    for (const key of '1234') screen.click({ target: { closest: () => ({ dataset: { digit: key } }) } });
    await Promise.resolve();
  }
  screen.click({ target: screen.querySelector('#lockLang') });
  assert.match(screen.querySelector('#lockHint').textContent, /17 photos in this album/);
  assert.equal(screen.querySelector('#lockMsg').textContent, copy.lockErrorText(failure, 'en'));
});

test('reset strips before blocked storage and clears saved links on auth import failure', async t => {
  const doc = mockPage(t), storage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage'), original = location;
  const loc = new URL('https://example.test/photo-bucket-reset?bucket=' + BUCKET);
  globalThis.location = loc;
  globalThis.history = { replaceState(_, title, url) { loc.href = new URL(url, loc).href; } };
  globalThis.addEventListener = () => {};
  t.after(() => {
    Object.defineProperty(globalThis, 'sessionStorage', storage);
    globalThis.location = original; delete globalThis.history; delete globalThis.addEventListener;
  });
  loc.hash = 'token=' + TOKEN;
  let hashAtAccess;
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() {
    hashAtAccess ??= loc.hash; throw new DOMException('Blocked', 'SecurityError');
  } });
  await import('../photo-bucket/reset-page.js?blocked');
  assert.equal(hashAtAccess, '');
  assert.equal(doc.getElementById('resetText').textContent, copy.words('ar').storageBlocked);
  Object.defineProperty(globalThis, 'sessionStorage', storage);
  loc.hash = 'token=' + TOKEN;
  // Node cannot import the browser Firebase modules.
  await import('../photo-bucket/reset-page.js?authFailure');
  assert.equal(loc.hash, '');
  assert.equal(copy.loadResetToken(sessionStorage, BUCKET), null);
});
