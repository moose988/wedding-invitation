import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { platformAdminRecord, ensureStaffSession, endStaffSession, staffSessionValid, staffTwoStep } from '../account-access.js';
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

test('dev server defaults staff email codes off only in emulator mode', async () => {
  const source = await readFile(new URL('../scripts/dev-server.mjs', import.meta.url), 'utf8');
  assert.match('/api/admin-2fa', /^\/api\/([a-z][a-z0-9-]*)$/);
  assert.match(source, /if \(emulatorMode\) \{[\s\S]*?if \(defaultedAdmin2faMode\) process\.env\.ADMIN_2FA_MODE = 'off';[\s\S]*?\n\}/);
  assert.match(source, /let defaultedAdmin2faMode = false;\s*\nif \(emulatorMode\) \{\s*\n\s*defaultedAdmin2faMode = process\.env\.ADMIN_2FA_MODE === undefined;/);
  assert.match(source, /if \(defaultedAdmin2faMode\) console\.log\('Staff email code:           off locally \(set ADMIN_2FA_MODE=required to test it\)'\);/);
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
  assert.match(panel, /<button[^>]+id="staffBackupToggle"/);
  const input = panel.match(/<input[^>]*id="staffCode"[^>]*>/)?.[0];
  for (const attr of ['type="text"', 'inputmode="numeric"', 'autocomplete="one-time-code"', 'pattern="\\d{6}"', 'maxlength="6"', 'dir="ltr"']) {
    assert.ok(input?.includes(attr), attr);
  }
});

test('staff copy is complete in both languages without dashes', () => {
  for (const lang of ['en', 'ar']) {
    const copy = loginCopy(lang, 'admin');
    for (const suffix of ['Title', 'Body', 'Label', 'Confirm', 'Resend', 'Countdown', 'Switch', 'Wrong', 'Expired', 'Limited', 'Locked', 'Mail', 'Unavailable', 'Network', 'Reauth', 'SessionEnded', 'BackupToggle', 'EmailToggle', 'BackupLabel', 'BackupWrong', 'BackupTitle']) {
      const value = copy['staff' + suffix];
      assert.ok(value?.trim(), lang + suffix);
      assert.doesNotMatch(value, /[-–—]/);
      if (lang === 'ar') assert.match(value, /[ء-ي]/);
    }
  }
});

test('platformAdminRecord returns only enabled records', async () => {
  const db = {};
  for (const data of [null, {}, { enabled: false }, { enabled: true, admin2faSid: 'sid' }]) {
    const api = {
      doc: (...args) => args,
      getDoc: async ref => {
        assert.deepEqual(ref, [db, 'platformAdmins', 'staff-id']);
        return { exists: () => data !== null, data: () => data };
      },
    };
    assert.equal(await platformAdminRecord(api, db, 'staff-id'), data?.enabled === true ? data : null);
  }
});

test('staff startup checks the cached token and signs out at expiry or immediately if invalid', async () => {
  const auth = {};
  const claims = { admin2faSid: 'sid', admin2faUntil: 10 };
  for (const [token, nowMs, valid, reject, options] of [
    [{ claims }, 7501, true, false],
    [{ claims }, 7501, true, false, { record: { ...claims } }],
    [{ claims }, 7501, false, false, { record: { ...claims, admin2faSid: 'other' } }],
    [{ claims }, 7501, false, false, { record: { ...claims, admin2faUntil: 11 } }],
    [{}, 7501, false, false],
    [{ claims }, 10000, false, false],
    [{ claims }, 10001, false, true],
  ]) {
    const events = [];
    let timer;
    const api = {
      getIdTokenResult: async (...args) => { events.push(args); return token; },
      signOut: async target => { events.push(target); if (reject) throw new Error('offline'); },
    };
    assert.equal(await ensureStaffSession(api, auth, user, {
      ...options, now: () => nowMs, go: url => events.push(url),
      setTimer: (run, delay) => { timer = { run, delay }; },
    }), valid);
    if (valid) {
      assert.deepEqual(events, [[user]]);
      assert.equal(timer.delay, 2499);
      await timer.run();
    } else assert.equal(timer, undefined);
    assert.deepEqual(events, [[user], auth, './dashboard-login.html?message=staff-session']);
  }
});

test('staff session expires if token lookup completes after its expiry', async () => {
  let clock = 9999;
  const events = [];
  const api = {
    getIdTokenResult: async () => { clock = 10000; return { claims: { admin2faSid: 'sid', admin2faUntil: 10 } }; },
    signOut: async auth => events.push(auth),
  };
  assert.equal(await ensureStaffSession(api, {}, user, {
    now: () => clock,
    go: url => events.push(url),
    setTimer: () => assert.fail('expired session must not schedule a timer'),
  }), false);
  assert.deepEqual(events, [{}, './dashboard-login.html?message=staff-session']);
});

test('accessible wedding resolution marks staff login redirect before returning empty', async () => {
  const source = await readFile(new URL('../dashboard.js', import.meta.url), 'utf8');
  assert.match(source, /if \(!await ensureStaffSession\(accountApi, state\.services\.auth, user, \{ record \}\)\) \{\s*state\.redirectingToEvents = true;\s*return "";/);
});

test('ending staff access posts the bearer and tolerates offline and stalled requests', { timeout: 1000 }, async () => {
  let request;
  await endStaffSession(user, async (url, options) => {
    request = { url, ...options };
    return { ok: true, status: 200, json: async () => ({}) };
  });
  assert.equal(request.url, '/api/admin-2fa');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.Authorization, 'Bearer idToken');
  assert.deepEqual(JSON.parse(request.body), { action: 'end' });
  await endStaffSession(user, async () => { throw new Error('offline'); });
  await endStaffSession(user, () => new Promise(() => {}), 10);
});

for (const page of ['partner-applications', 'customers', 'clients', 'weddings', 'dashboard']) {
  test(page + ' checks each admin session and ends it before Firebase sign out', async () => {
    const source = await readFile(new URL('../' + page + '.js', import.meta.url), 'utf8');
    const checks = source.split(/const record = await platformAdminRecord\(/).slice(1);
    assert.equal(checks.length, page === 'dashboard' ? 2 : 1);
    for (const check of checks) {
      const guard = check.slice(check.indexOf('\n')).trimStart();
      const session = guard.slice(guard.indexOf('!await ensureStaffSession'));
      if (page === 'weddings' || (page === 'dashboard' && check.startsWith('accountApi, state.services.db, state.currentUser.uid)'))) {
        assert.match(guard, /^state\.isAdmin = Boolean\(record\);\s*(?:state\.roleResolved = true;\s*)?if \(state\.isAdmin && !await ensureStaffSession/);
      } else if (page === 'dashboard') {
        assert.match(guard, /^if \(record\) \{\s*if \(!await ensureStaffSession/);
      } else {
        assert.match(guard, /^if \(!record\) \{ location\.replace\(CUSTOMER_ADMIN_REDIRECT\); return; \}\s*if \(!await ensureStaffSession/);
      }
      assert.match(session, /^!await ensureStaffSession\([^\n]+, \{ record \}\)\) (?:return\b|\{\s*state\.redirectingToEvents = true;\s*return\s*"";\s*\})/);
    }
    assert.ok(/await endStaffSession\([^)]+\);\s*await (?:api\.)?signOut\(state\.services\.auth\)/.test(source));
  });
}

test('emergency codes preserve zeroes and require four matching digits', async () => {
  const { digits, matchingCode, nextStep } = await import('../staff-security.js');
  assert.equal(digits('٠۱ 2٣'), '0123');
  assert.equal(matchingCode('0123', '0123'), true);
  for (const value of ['123', '12345', 'abcd', '']) assert.equal(matchingCode(value, value), false);
  assert.equal(matchingCode('0123', '0124'), false);
  for (const backup of [true, false]) assert.equal(nextStep(false, backup), 'set');
  assert.equal(nextStep(true, true), 'choice');
  assert.equal(nextStep(true, false), 'done');
  assert.equal(nextStep(undefined, true), 'retry');
});

test('emergency alerts mask addresses and target the affected account', async () => {
  const { alertText, alertActions, securityCopy } = await import('../staff-security.js');
  const event = { id: 'event', uid: 'other', email: 'anna@example.org', at: 1700000000000, type: 'emergency-locked' };
  assert.deepEqual(alertActions(event), [{ action: 'ack-alert', id: 'event' }, { action: 'unlock-emergency', uid: 'other' }]);
  assert.match(alertText(event, 'en'), /a\*\*\*@example.org.*3 wrong emergency codes, code locked at .+2023/);
  event.type = 'emergency-used';
  assert.equal(alertActions(event).length, 1);
  assert.match(alertText(event, 'en'), /emergency code used at/);
  assert.match(alertText(event, 'ar'), /الطوارئ/);
  for (const key of 'security set change keep help repeat save mismatch locked missing wrong used lockEvent ack unlock recent none close saved unlocked retry label title toggle'.split(' ')) {
    for (const lang of ['en', 'ar']) {
      const value = securityCopy[lang][key];
      assert.match(value, lang === 'ar' ? /[ء-ي]/ : /[a-z]/);
      assert.doesNotMatch(value, /[-–—]/);
    }
  }
});

test('staff login and workspace wire emergency states without browser prompts', async () => {
  const source = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
  const login = await source('dashboard-login.js');
  const security = await source('staff-security.js');
  assert.match(login, /backup \? 4 : 6/);
  assert.match(login, /backup \? "off" : "one-time-code"/);
  assert.match(login, /MAIL_FAILED.*staff.toggle.focus/);
  for (const code of ['EMERGENCY_WRONG', 'EMERGENCY_LOCKED', 'EMERGENCY_NOT_SET', 'triesLeft', 'hasEmergencyCode', 'set-emergency', 'matchingCode', 'nextStep']) assert.ok(login.includes(code), code);
  assert.match(await source('dashboard-login.html'), /id="staffRepeat".*inputmode="numeric".*autocomplete="off"/);
  const init = (await source('weddings.js')).split('!await ensureStaffSession')[1].slice(0, 500);
  assert.match(init, /if \(state.isAdmin[\s\S]*mountSecurity/);
  assert.match(await source('api/admin-2fa.js'), /\{ id, type, at, uid, email:/);
  for (const part of ['showModal()', 'set-emergency', 'matchingCode', 'action: "status"', 'rtl']) assert.ok(security.includes(part), part);
  assert.doesNotMatch(login + security, /\b(?:alert|prompt|confirm)\s*\(/);
});
