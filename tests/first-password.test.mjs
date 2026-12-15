import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  validateNewPassword, needsNewPassword, saveNewPassword, errorKeyForCode,
  FIRST_PASSWORD_COPY, sendToPasswordSetup,
  gateNewPassword, PASSWORD_SETUP_URL, SESSION_REQUIRED_URL,
} from '../first-password.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const valid = 'x'.repeat(8);

test('validate password length before confirmation', () => {
  for (const [password, key] of [
    ['', 'newRequired'], ['x'.repeat(7), 'tooShort'], [' '.repeat(8), 'tooShort'],
    ['   abcd   ', 'tooShort'], ['x'.repeat(129), 'tooLong'],
  ]) assert.deepEqual(validateNewPassword({ password }), { password: key, confirm: null });
  for (const [confirm, key] of [['', 'confirmRequired'], ['other', 'mismatch'], [valid, null]]) {
    assert.deepEqual(validateNewPassword({ password: valid, confirm }), { password: null, confirm: key });
  }
});

test('claim check requires boolean true and propagates failures', async () => {
  assert.equal(await needsNewPassword(null), false);
  for (const value of [true, false, undefined, 'true']) {
    const claims = value === undefined ? {} : { mustChangePassword: value };
    assert.equal(await needsNewPassword({
      async getIdTokenResult(forceRefresh) {
        assert.equal(forceRefresh, true);
        return { claims };
      },
    }), value === true);
  }
  await assert.rejects(needsNewPassword({ async getIdTokenResult() { throw Error('offline'); } }), /offline/);
  let url;
  sendToPasswordSetup({ location: { replace(value) { url = value; } } });
  assert.equal(url, './dashboard-login.html?setup=password');
});

test('password gate stops loading only when redirecting', async () => {
  for (const [getIdTokenResult, stop, expected] of [
    [async () => ({ claims: { mustChangePassword: true } }), true, [PASSWORD_SETUP_URL]],
    [async () => ({ claims: {} }), false, []],
    [async () => { throw Error('offline'); }, true, [SESSION_REQUIRED_URL]],
  ]) {
    const redirects = [];
    const win = { location: { replace(url) { redirects.push(url); } } };
    assert.equal(await gateNewPassword({ getIdTokenResult }, win), stop);
    assert.deepEqual(redirects, expected);
  }
});

test('save sends authenticated JSON and distinguishes server and network errors', async () => {
  const user = { getIdToken: async () => 't1' };
  const save = fetch => saveNewPassword(user, valid, fetch);
  let request;
  await save(async (...args) => { request = args; return { ok: true }; });
  assert.deepEqual(request, ['/api/account-password', {
    method: 'POST', headers: { Authorization: 'Bearer t1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: valid }),
  }]);
  await assert.rejects(save(async () => new Response('{"code":"REAUTH_REQUIRED"}', { status: 401 })),
    { code: 'REAUTH_REQUIRED', status: 401 });
  await assert.rejects(save(async () => new Response('oops', { status: 500 })), { code: 'INTERNAL', status: 500 });
  await assert.rejects(save(async () => { throw Error(); }), { code: 'NETWORK' });
});

test('error keys and bilingual copy', () => {
  for (const [code, key] of Object.entries({
    REAUTH_REQUIRED: 'reauth', UNAUTHENTICATED: 'reauth', NETWORK: 'network',
    WEAK_PASSWORD: 'tooShort', NOT_REQUIRED: null, INTERNAL: 'failed', UNKNOWN: 'failed',
  })) assert.equal(errorKeyForCode(code), key);
  const { en, ar } = FIRST_PASSWORD_COPY;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ar).sort());
  for (const copy of [en, ar]) for (const value of Object.values(copy)) assert.doesNotMatch(value, / - |—|–/);
});

test('signed in pages gate access before fetching weddings', () => {
  for (const file of ['weddings.js', 'dashboard.js', 'side.js', 'checkin.js', 'photo-bucket/auth.js']) {
    const source = read(file);
    assert.match(source, /import \{ gateNewPassword \} from ["']\.\.?\/first-password\.js\?v=20261216-first-password-2["']/);
    assert.match(source, /await gateNewPassword\(user\)/);
  }
  const source = read('weddings.js').split('onAuthStateChanged(')[1];
  assert.ok(source.indexOf('gateNewPassword(') >= 0 && source.indexOf('gateNewPassword(') < source.search(/getDocs?\(/));
});

test('both login pages provide mandatory setup', () => {
  for (const file of ['dashboard-login.html', 'customer-login.html']) {
    const html = read(file);
    assert.match(html, /id="passwordSetupDialog"/);
    assert.match(html, /id="passwordSetupForm"[^>]*novalidate/);
    assert.equal(html.match(/autocomplete="new-password"/g)?.length, 2);
  }
  assert.match(read('dashboard-login.js'), /addEventListener\(["']cancel["'],[^;]*preventDefault\(\)/);
});
