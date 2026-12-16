import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { staffSessionValid, staffTwoStep } from '../account-access.js';
import { loginCopy } from '../login-i18n.js';

test('staff sessions need a nonempty sid and integer expiry strictly in the future', () => {
  const valid = (claims, now = 9999) => staffSessionValid({ claims }, now);
  const claims = { admin2faSid: 'sid', admin2faUntil: 10 };
  assert.equal(valid(claims), true);
  assert.equal(valid({ admin2faUntil: 10 }), false);
  for (const admin2faSid of ['', 42]) assert.equal(valid({ ...claims, admin2faSid }), false);
  for (const admin2faUntil of [10.1, '10']) assert.equal(valid({ ...claims, admin2faUntil }), false);
  assert.equal(valid(claims, 10000), false);
  assert.equal(valid(claims, 10001), false);
});

const user = { getIdToken: async () => 'idToken' };

test('staff requests post JSON with the Firebase bearer and preserve HTTP errors', async () => {
  const body = { action: 'verify', code: '012345' };
  const data = { code: 'CODE_WRONG', triesLeft: 4 };
  let request;
  const result = await staffTwoStep(user, body, async (url, options) => {
    request = { url, ...options };
    return { ok: false, status: 400, json: async () => data };
  });
  assert.equal(request.url, '/api/admin-2fa');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.Authorization, 'Bearer idToken');
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(request.body), body);
  assert.deepEqual(result, { ok: false, status: 400, data });
});

test('connection failures produce NETWORK', async () => {
  const result = await staffTwoStep(user, { action: 'send' }, async () => { throw new Error('offline'); });
  assert.deepEqual(result, { ok: false, status: 0, data: { code: 'NETWORK' } });
});

test('the hidden staff panel accepts a six digit one time code', async () => {
  const html = await readFile(new URL('../dashboard-login.html', import.meta.url), 'utf8');
  const panel = html.match(/<section[^>]*id="staffCodePanel"[^>]*hidden[^>]*>[\s\S]*?<\/section>/)?.[0];
  assert.ok(panel);
  const input = panel.match(/<input[^>]*id="staffCode"[^>]*>/)?.[0];
  for (const attr of ['type="text"', 'inputmode="numeric"', 'autocomplete="one-time-code"', 'pattern="\\d{6}"', 'maxlength="6"', 'dir="ltr"']) {
    assert.ok(input?.includes(attr), attr);
  }
});

test('staff copy is complete in both languages without dashes', () => {
  for (const lang of ['en', 'ar']) {
    const copy = loginCopy(lang, 'admin');
    for (const suffix of ['Title', 'Body', 'Label', 'Confirm', 'Resend', 'Countdown', 'Switch', 'Wrong', 'Expired', 'Limited', 'Locked', 'Mail', 'Unavailable', 'Network', 'Reauth']) {
      const value = copy['staff' + suffix];
      assert.ok(value?.trim(), lang + suffix);
      assert.doesNotMatch(value, /[-–—]/);
      if (lang === 'ar') assert.match(value, /[ء-ي]/);
    }
  }
});
