import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  COOLDOWN_MS,
  RESET_COPY,
  buildActionCodeSettings,
  cooldownRemainingMs,
  isValidResetEmail,
  pickResetLanguage,
  requestPasswordReset,
} from '../password-reset.js';

const auth = { name: 'auth' };
const run = (sendPasswordResetEmail, extra = {}) => requestPasswordReset({
  sendPasswordResetEmail, auth, email: ' Person@Example.test ', origin: 'https://events.example.test', lang: 'en', now: 1000, lastSentAt: 0, ...extra,
});

test('success, unknown account and bad-credential style outcomes all give the same neutral message', async () => {
  const ok = await run(async () => {});
  const unknown = await run(async () => { throw Object.assign(new Error('x'), { code: 'auth/user-not-found' }); });
  assert.equal(ok.status, 'sent');
  assert.deepEqual(unknown, ok);
  assert.equal(ok.message, 'If an account exists for this email, we sent a reset link. Check your inbox and spam folder.');
  assert.equal(ok.cooldownMs, COOLDOWN_MS);
});

test('neutral message exists in Arabic and has no dashes in user facing copy', async () => {
  const ar = await run(async () => {}, { lang: 'ar' });
  assert.equal(ar.message, RESET_COPY.ar.neutral);
  assert.notEqual(ar.message, RESET_COPY.en.neutral);
  for (const lang of ['en', 'ar']) for (const text of Object.values(RESET_COPY[lang])) assert.doesNotMatch(text, /[-–—]/);
});

test('error mapping is friendly and never reveals account state', async () => {
  const fail = (code) => run(async () => { throw Object.assign(new Error('x'), { code }); });
  assert.equal((await fail('auth/too-many-requests')).status, 'rate-limited');
  assert.equal((await fail('auth/too-many-requests')).message, RESET_COPY.en.tooMany);
  assert.equal((await fail('auth/network-request-failed')).message, RESET_COPY.en.network);
  assert.equal((await fail('auth/network-request-failed')).status, 'error');
  assert.equal((await fail('auth/internal-error')).message, RESET_COPY.en.generic);
  assert.equal((await fail(undefined)).message, RESET_COPY.en.generic);
  // invalid-email from the server must not be distinguishable from success
  assert.equal((await fail('auth/invalid-email')).status, 'sent');
  // network errors do not start the cooldown, rate limits do
  assert.equal((await fail('auth/network-request-failed')).cooldownMs, 0);
  assert.equal((await fail('auth/too-many-requests')).cooldownMs, COOLDOWN_MS);
});

test('invalid email is rejected client side before any Firebase call', async () => {
  let calls = 0;
  for (const email of ['', '   ', 'nope', 'a@b', 'a b@c.d']) {
    const result = await requestPasswordReset({ sendPasswordResetEmail: async () => { calls += 1; }, auth, email, origin: 'https://x.test', lang: 'en', now: 5, lastSentAt: 0 });
    assert.equal(result.status, 'invalid-email');
    assert.equal(result.message, RESET_COPY.en.invalidEmail);
  }
  assert.equal(calls, 0);
  assert.equal(isValidResetEmail('person+tag@example.test'), true);
});

test('cooldown blocks a second send for 60 seconds without calling Firebase', async () => {
  assert.equal(COOLDOWN_MS, 60000);
  assert.equal(cooldownRemainingMs(100000, 100000), 60000);
  assert.equal(cooldownRemainingMs(100000, 130000), 30000);
  assert.equal(cooldownRemainingMs(100000, 160000), 0);
  assert.equal(cooldownRemainingMs(0, 5), 0);
  let calls = 0;
  const result = await run(async () => { calls += 1; }, { lastSentAt: 50000, now: 80000 });
  assert.equal(result.status, 'cooldown');
  assert.equal(result.cooldownMs, 30000);
  assert.equal(calls, 0);
});

test('Firebase gets the trimmed email, the page origin continue url and no in-app handling', async () => {
  let seen;
  await run(async (...args) => { seen = args; });
  let customerSeen;
  await run(async (...args) => { customerSeen = args; }, { surface: 'customer' });
  assert.equal(customerSeen[2].url, 'https://events.example.test/customer-login');
  assert.equal(seen[0], auth);
  assert.equal(seen[1], 'Person@Example.test');
  assert.deepEqual(seen[2], { url: 'https://events.example.test/dashboard-login', handleCodeInApp: false });
  assert.deepEqual(buildActionCodeSettings('http://127.0.0.1:5173'), { url: 'http://127.0.0.1:5173/dashboard-login', handleCodeInApp: false });
  assert.deepEqual(buildActionCodeSettings('http://127.0.0.1:5173', 'admin'), { url: 'http://127.0.0.1:5173/dashboard-login', handleCodeInApp: false });
  assert.deepEqual(buildActionCodeSettings('https://events.example.test', 'customer'), { url: 'https://events.example.test/customer-login', handleCodeInApp: false });
  // anything outside the allow list falls back to the admin page, never a caller supplied path
  for (const surface of ['//evil.test', '/x', 'Customer', null, 42]) assert.equal(buildActionCodeSettings('https://a.test', surface).url, 'https://a.test/dashboard-login');
});

test('language pick prefers the query, then storage, then the browser', () => {
  assert.equal(pickResetLanguage({ query: 'ar', stored: 'en', browser: 'en-US' }), 'ar');
  assert.equal(pickResetLanguage({ query: '', stored: 'ar', browser: 'en-US' }), 'ar');
  assert.equal(pickResetLanguage({ query: '', stored: '', browser: 'ar-AE' }), 'ar');
  assert.equal(pickResetLanguage({ query: 'fr', stored: '', browser: 'en-US' }), 'en');
});

test('login page wires the forgot password panel and drops the failure gated WhatsApp link', async () => {
  const [html, js, config] = await Promise.all(['../dashboard-login.html', '../dashboard-login.js', '../firebase-config.js'].map((f) => readFile(new URL(f, import.meta.url), 'utf8')));
  assert.match(html, /id="forgotPasswordLink"/);
  assert.match(html, /id="resetPanel"[^>]*hidden/);
  assert.match(html, /id="resetSendButton"/);
  assert.match(html, /data-reset-support/);
  assert.match(config, /sendPasswordResetEmail,/);
  assert.match(js, /requestPasswordReset/);
  assert.doesNotMatch(js, /shouldShowRecovery/);
});

test('customer sign in page carries the same panel and no failure gated WhatsApp paragraph', async () => {
  const html = await readFile(new URL('../customer-login.html', import.meta.url), 'utf8');
  for (const id of ['forgotPasswordLink', 'resetPanel', 'resetForm', 'resetEmail', 'resetSendButton']) assert.match(html, new RegExp(`id="${id}"`));
  assert.doesNotMatch(html, /customerPasswordRecovery/);
});

test('fix round 1: cooldown busy ring, customer motion, shared storage, focus and ltr email are wired', async () => {
  const [js, css, dashHtml, custHtml] = await Promise.all(['../dashboard-login.js', '../dashboard-login.css', '../dashboard-login.html', '../customer-login.html'].map((f) => readFile(new URL(f, import.meta.url), 'utf8')));
  assert.match(js, /classList\.remove\("is-busy", "is-auto-busy"\)/);
  assert.match(js, /localStorage\.getItem\(RESET_SENT_KEY\)/);
  assert.doesNotMatch(js, /sessionStorage\.(get|set)Item\(RESET_SENT_KEY/);
  assert.match(js, /accountSurface === "customer"/);
  assert.match(js, /status\.focus\(\)/);
  assert.match(css, /planner-login__reset-form \.planner-login__submit:disabled:not\(\[aria-busy="true"\]\)\s*\{[^}]*cursor: not-allowed/);
  // W15 removed the customer motion layer: nothing animates the reset panel or its form.
  assert.doesNotMatch(css, /planner-login__reset[^{]*\{[^}]*animation(?!: none)/);
  for (const html of [dashHtml, custHtml]) { assert.match(html, /id="resetEmail"[^>]*dir="ltr"/); assert.match(html, /id="resetStatus"[^>]*tabindex="-1"/); }
  assert.doesNotMatch(custHtml, /customer-login__recovery|customer-access\.css/);
});
