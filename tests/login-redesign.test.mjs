import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { LOGIN_COPY, loginCopy, signInErrorKey, validateLogin } from '../login-i18n.js';

const read = (f) => readFile(new URL(`../${f}`, import.meta.url), 'utf8');
const pages = { admin: 'dashboard-login.html', customer: 'customer-login.html' };

test('sign in copy has the same keys in English and Arabic for both pages, with no dashes', () => {
  for (const surface of ['admin', 'customer']) {
    const en = loginCopy('en', surface);
    const ar = loginCopy('ar', surface);
    assert.deepEqual(Object.keys(ar).sort(), Object.keys(en).sort(), `${surface} keys match`);
    for (const [key, value] of Object.entries(ar)) {
      assert.equal(typeof value, 'string');
      assert.ok(value.trim(), `${surface}.ar.${key} is filled`);
      assert.doesNotMatch(value, /[-–—]/, `${surface}.ar.${key} has no dash`);
      assert.doesNotMatch(en[key], /[-–—]/, `${surface}.en.${key} has no dash`);
    }
    assert.match(ar.title, /[؀-ۿ]/, 'Arabic title is Arabic');
  }
  // anything unknown falls back to English, never throws
  assert.equal(loginCopy('fr', 'admin').submit, LOGIN_COPY.en.common.submit);
  assert.equal(loginCopy('en', 'weird').title, LOGIN_COPY.en.admin.title);
});

test('inline validation catches empty and malformed input before any Firebase call', () => {
  assert.deepEqual(validateLogin({ email: '', password: '' }), { email: 'emailRequired', password: 'passwordRequired' });
  assert.deepEqual(validateLogin({ email: '  ', password: 'x' }), { email: 'emailRequired', password: null });
  assert.deepEqual(validateLogin({ email: 'nope', password: 'x' }), { email: 'emailInvalid', password: null });
  assert.deepEqual(validateLogin({ email: ' person@example.test ', password: 'secret' }), { email: null, password: null });
  // a password made of spaces is still a password; only empty is rejected
  assert.deepEqual(validateLogin({ email: 'a@b.co', password: ' ' }), { email: null, password: null });
});

test('sign in errors map to friendly copy that never reveals whether an account exists', () => {
  for (const code of ['auth/invalid-credential', 'auth/invalid-login-credentials', 'auth/wrong-password', 'auth/user-not-found', 'auth/invalid-email', 'auth/user-disabled']) {
    assert.equal(signInErrorKey(code), 'credentials', String(code));
  }
  assert.equal(signInErrorKey('auth/too-many-requests'), 'tooMany');
  assert.equal(signInErrorKey('auth/network-request-failed'), 'network');
});

test('M1: only credential codes say the details do not match; anything else is an unexpected error', () => {
  // a Firestore failure after a good sign in, a JS exception, or an unknown auth code
  for (const code of [undefined, null, '', 'permission-denied', 'unavailable', 'auth/something-new', 'auth/internal-error', 'credentials']) {
    assert.equal(signInErrorKey(code), 'unexpected', String(code));
  }
  assert.equal(LOGIN_COPY.en.common.unexpected, 'Something went wrong. Please try again.');
  assert.match(LOGIN_COPY.ar.common.unexpected, /[؀-ۿ]/);
  assert.doesNotMatch(LOGIN_COPY.ar.common.unexpected, /[-–—]/);
});

test('M1 and L1, L4: the sign in script logs unexpected failures in full, links the error to the password and resets its type', async () => {
  const js = await read('dashboard-login.js');
  const handle = js.slice(js.indexOf('async function handleLogin'), js.indexOf('function setStatus'));
  assert.match(handle, /if \(key === "unexpected"\) console\.error\(error\);/, 'unexpected failures keep the stack');
  assert.match(handle, /else console\.warn\("Sign in did not complete\.", error\?\.code\)/, 'expected failures log only the code');
  // L4: the field is a password field again before credentials leave the page, so save prompts see it
  assert.ok(handle.indexOf('setPasswordVisible(false)') > -1, 'password type is reset');
  assert.ok(handle.indexOf('setPasswordVisible(false)') < handle.indexOf('signInWithEmailAndPassword'), 'reset happens before sign in');
  // L1: while a sign in error shows (credentials included), the password field is described by the status line
  assert.match(js, /PASSWORD_DESCRIBED_BY = "loginPasswordError capsLockHint"/);
  assert.match(js, /setAttribute\("aria-describedby", tone === "error" \? `\$\{PASSWORD_DESCRIBED_BY\} authStatus` : PASSWORD_DESCRIBED_BY\)/);
});

test('M3: every sign in and reset form posts, so a password never lands in the URL when scripts fail', async () => {
  for (const file of Object.values(pages)) {
    const html = await read(file);
    const forms = html.match(/<form\b[^>]*>/g);
    assert.equal(forms.length, 3, `${file} has sign in, reset and password setup forms`);
    for (const form of forms) assert.match(form, /\bmethod="post"/, `${file}: ${form}`);
  }
});

test('M2 and L2, L3, L5: spacing, placeholder contrast, press states and a gated entrance', async () => {
  const css = await read('dashboard-login.css');
  // (a) the title sits next to its description; the reserved height lives on the whole heading
  assert.doesNotMatch(css, /\.planner-login__card h1 \{[^}]*min-height/, 'no min-height on the title');
  assert.doesNotMatch(css, /\.planner-login__lede \{[^}]*min-height/, 'no min-height on the description');
  assert.match(css, /@media \(max-width: 479px\) \{\s*\.admin-login-page \.planner-login__card-heading \{\s*min-height: \d+px;/);
  assert.match(css, /\.customer-login-page \.planner-login__card-heading \{\s*min-height: \d+px;/);
  // (b) the password error shares the Forgot row with the caps hint, and wins over it
  for (const file of Object.values(pages)) {
    const html = await read(file);
    assert.match(html, /class="planner-login__assist">\s*<div class="planner-login__assist-message">\s*<p class="planner-login__field-error" id="loginPasswordError"><\/p>\s*<p class="planner-login__caps" id="capsLockHint"/, `${file}: error and caps hint share the start of the row`);
  }
  assert.match(css, /\.planner-login__assist-message \.planner-login__field-error:not\(:empty\) \+ \.planner-login__caps \{[^}]*display: none/);
  assert.match(css, /\.planner-login__assist \{[^}]*height: 44px/);
  // (c) desktop: no empty band between Sign in and the footer rule
  const desktop = css.slice(css.indexOf('/* ---------- Desktop'));
  assert.match(desktop, /\.planner-login__status \{\s*margin-top: 8px;/);
  assert.match(desktop, /\.planner-login__card-footer \{\s*margin-top: 0;/);
  // L2
  assert.match(css, /\.planner-login__input::placeholder \{[^}]*color: #6f756d/);
  // L3: every button has a short press tint, not just Sign in
  for (const sel of ['password-toggle', 'lang', 'forgot', 'link-button']) {
    assert.match(css, new RegExp(`\\.planner-login__${sel}:active[^{]*\\{[^}]*transition-duration: 100ms`), `${sel} has a press state`);
  }
  // L5: the card waits for the Arabic copy before it rises
  assert.match(css, /html:not\(\[data-i18n-pending\]\) \.planner-login__card \{\s*animation: login-rise/);
});

test('both sign in pages are fully translatable: every visible text node is keyed', async () => {
  for (const [surface, file] of Object.entries(pages)) {
    const html = await read(file);
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    const copy = loginCopy('en', surface);
    const allowed = new Set(['QD Events', 'QD', 'EN', 'ع']);
    for (const match of main.matchAll(/<([a-z0-9]+)([^>]*)>([^<]+)</g)) {
      const text = match[3].trim();
      if (!text || allowed.has(text)) continue;
      assert.match(match[2], /data-i18n(-reset)?="/, `${file}: "${text}" needs a data-i18n key`);
    }
    for (const [, key] of html.matchAll(/data-i18n(?:-aria|-placeholder)?="([^"]+)"/g)) assert.ok(key in copy, `${file}: key ${key} exists`);
    assert.doesNotMatch(html, /sign-in/i, `${file}: no dashed "sign-in" copy`);
  }
});

test('sign in pages keep the ids, autocomplete and ltr fields scripts rely on', async () => {
  for (const file of Object.values(pages)) {
    const html = await read(file);
    for (const id of ['loginForm', 'loginEmail', 'loginPassword', 'loginSubmitButton', 'loginSubmitLabel', 'authStatus', 'loginEyebrow', 'loginTitle', 'loginDescription', 'forgotPasswordLink', 'resetPanel', 'resetForm', 'resetEmail', 'resetSendButton', 'resetStatus', 'langToggle', 'capsLockHint', 'loginEmailError', 'loginPasswordError']) {
      assert.match(html, new RegExp(`id="${id}"`), `${file}: #${id}`);
    }
    assert.match(html, /id="loginForm"[^>]*novalidate/, `${file}: inline validation replaces browser bubbles`);
    assert.match(html, /id="loginEmail"[^>]*autocomplete="username"/s);
    assert.match(html, /id="loginPassword"[^>]*autocomplete="current-password"/s);
    for (const id of ['loginEmail', 'loginPassword', 'resetEmail']) assert.match(html, new RegExp(`id="${id}"[^>]*dir="ltr"`, 's'), `${file}: #${id} stays ltr`);
    assert.match(html, /<label[^>]*for="loginEmail"/);
    assert.match(html, /<label[^>]*for="loginPassword"/);
    assert.match(html, /id="loginEmail"[^>]*aria-describedby="loginEmailError"/s);
    assert.match(html, /id="loginPassword"[^>]*aria-describedby="[^"]*loginPasswordError/s);
    assert.match(html, /data-password-toggle/);
    assert.match(html, /IBM\+Plex\+Sans\+Arabic/, `${file}: Arabic face already used on the site`);
    assert.doesNotMatch(html, /customer-login-motion|dashboard\.css|admin-login\.css|customer-access\.css/, `${file}: one lean stylesheet`);
  }
  const [admin, customer] = await Promise.all(Object.values(pages).map(read));
  const versions = (html, name) => [...html.matchAll(new RegExp(`${name}\\?v=([^"]+)"`, 'g'))].map((m) => m[1]);
  for (const name of ['dashboard-login\\.css', 'dashboard-login\\.js', 'login-i18n\\.js']) {
    assert.deepEqual(versions(admin, name), versions(customer, name), `${name} version matches on both pages`);
    assert.equal(versions(admin, name).length, 1);
  }
  assert.match(customer, /data-account-surface="customer"/);
});

test('sign in script wires language, caps lock, inline errors and N1 focus rule', async () => {
  const js = await read('dashboard-login.js');
  assert.match(js, /localStorage\.setItem\(LANG_KEY/);
  assert.match(js, /getModifierState\("CapsLock"\)/);
  assert.match(js, /validateLogin\(/);
  assert.match(js, /signInErrorKey\(/);
  // N1: an invalid email keeps focus in the email field; only sent and rate limited move it to the status
  assert.match(js, /if \(result\.status === "sent" \|\| result\.status === "rate-limited"\) status\.focus\(\);/);
  assert.match(js, /else if \(result\.status === "invalid-email"\) resetEmail\.focus\(\);/);
  // sign in itself is unchanged
  assert.match(js, /signInWithEmailAndPassword\(services\.auth, email, password\)/);
  assert.match(js, /photoBucketReturn\(params\.get\("next"\), window\.location\.href\)/);
  assert.match(js, /soleBucketTarget\(linkedBuckets\)/);
});

test('N2: local preview serves the clean sign in urls exactly like vercel.json', async () => {
  const [vercel, dev] = await Promise.all([read('vercel.json'), read('scripts/dev-server.mjs')]);
  const rewrites = new Map(JSON.parse(vercel).rewrites.map(({ source, destination }) => [source, destination]));
  assert.equal(rewrites.get('/customer-login'), '/customer-login.html');
  assert.equal(rewrites.get('/dashboard-login'), '/dashboard-login.html');
  assert.match(dev, /const pageRoutes = new Map\(deployment\.rewrites\.map/);
  assert.match(dev, /pageRoutes\.get\(pathname\)/);
});

test('motion is calm and switched off for reduced motion; reset panel is never hidden by an entrance animation', async () => {
  const css = await read('dashboard-login.css');
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.doesNotMatch(css, /planner-login__reset[^{]*\{[^}]*animation(?!: none)/);
  assert.match(css, /min-height: 44px/);
  // Arabic must not inherit Latin letter spacing, which breaks letter joining
  assert.match(css, /:lang\(ar\)[^{]*\{[^}]*letter-spacing: 0/);
});

test('language choice uses the templates page key and sets lang, dir and every keyed string', async () => {
  const { LANG_KEY, applyStaticCopy, initialLanguage } = await import('../login-i18n.js');
  const templates = await read('templates.js');
  assert.equal(LANG_KEY, 'qd-templates-lang');
  assert.match(templates, new RegExp(`LANG_KEY = "${LANG_KEY}"`), 'same storage key as the templates page');

  const node = (data) => ({ dataset: data, textContent: 'x', placeholder: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } });
  const text = node({ i18n: 'title' });
  const reset = node({ i18nReset: 'link' });
  const aria = node({ i18nAria: 'langToggle' });
  const toggle = { dataset: {}, lang: '' };
  const removed = [];
  const doc = {
    title: '',
    body: { dataset: { accountSurface: 'customer' } },
    documentElement: { lang: 'en', dir: 'ltr', removeAttribute: (name) => removed.push(name) },
    querySelectorAll: (sel) => ({ '[data-i18n]': [text], '[data-i18n-reset]': [reset], '[data-i18n-aria]': [aria], '[data-i18n-placeholder]': [] })[sel] || [],
    getElementById: (id) => (id === 'langToggle' ? toggle : null),
  };
  applyStaticCopy(doc, 'ar');
  assert.equal(doc.documentElement.lang, 'ar');
  assert.equal(doc.documentElement.dir, 'rtl');
  assert.equal(text.textContent, LOGIN_COPY.ar.customer.title);
  assert.equal(reset.textContent, 'نسيت كلمة المرور؟');
  assert.equal(aria.attrs['aria-label'], LOGIN_COPY.ar.common.langToggle);
  assert.equal(toggle.dataset.active, 'ar');
  assert.equal(toggle.lang, 'en', 'the toggle label is read in the language it names');
  assert.ok(removed.includes('data-i18n-pending'), 'the early Arabic paint guard is released');
  applyStaticCopy(doc, 'en');
  assert.equal(doc.documentElement.dir, 'ltr');
  assert.equal(doc.title, LOGIN_COPY.en.customer.docTitle);

  const win = (search, stored, language = 'en-US') => ({ location: { search }, navigator: { language }, localStorage: { getItem: () => stored } });
  assert.equal(initialLanguage(win('?lang=ar', 'en')), 'ar');
  assert.equal(initialLanguage(win('', 'ar')), 'ar');
  assert.equal(initialLanguage(win('', null, 'ar-AE')), 'ar');
  assert.equal(initialLanguage({ location: { search: '' }, navigator: { language: 'en' }, localStorage: { getItem() { throw new Error('blocked'); } } }), 'en');
});

test('Arabic visitors never see an English first paint: a blocking head script sets rtl before styles', async () => {
  const early = await read('login-lang-early.js');
  assert.match(early, /qd-templates-lang/);
  assert.match(early, /dir = "rtl"/);
  assert.match(early, /i18nPending/);
  const css = await read('dashboard-login.css');
  // the guard can never strand the page: it reveals itself even if the module fails
  assert.match(css, /html\[data-i18n-pending\] \.planner-login \{[^}]*visibility: hidden[^}]*animation: [^;]*login-reveal/);
  for (const file of Object.values(pages)) {
    const html = await read(file);
    const head = html.slice(0, html.indexOf('</head>'));
    assert.ok(head.indexOf('login-lang-early.js') > -1 && head.indexOf('login-lang-early.js') < head.indexOf('dashboard-login.css'), `${file}: early script runs before styles`);
    assert.doesNotMatch(head, /<script[^>]*login-lang-early[^>]*(defer|async|module)/, `${file}: early script is parser blocking`);
  }
});

test('nothing moves: spinner shares the arrow slot, errors and status have reserved space', async () => {
  const css = await read('dashboard-login.css');
  for (const file of Object.values(pages)) {
    const html = await read(file);
    assert.match(html, /class="planner-login__submit-icon" aria-hidden="true">\s*<svg class="planner-login__spinner"[^>]*hidden[\s\S]*?<svg class="planner-login__submit-arrow"/, `${file}: spinner and arrow share one slot`);
    assert.match(html, /id="loginEmailError"/);
    assert.match(html, /class="planner-login__assist"[\s\S]*id="capsLockHint"[\s\S]*id="forgotPasswordLink"/, `${file}: caps hint and forgot link share one row`);
    assert.match(html, /id="loginPassword"[\s\S]*class="planner-login__assist"[\s\S]*id="loginPasswordError"/, `${file}: password error sits in the row under the field`);
    assert.match(html, /viewport-fit=cover/);
    assert.doesNotMatch(html, /user-scalable=no|maximum-scale/);
    assert.match(html, /<html lang="en" dir="ltr">/);
  }
  assert.match(css, /\.planner-login__submit-icon \{[^}]*position: absolute/);
  assert.match(css, /\.planner-login__field-error \{[^}]*min-height: 20px/);
  assert.match(css, /\.planner-login__status \{[^}]*min-height: 40px/);
  assert.match(css, /\.planner-login__assist \{[^}]*\bheight: 44px/);
  // the shared busy ring from skeleton.css would push the label sideways on the sign in button
  assert.match(css, /\.planner-login__submit\.is-busy::before \{[^}]*content: none/);
  // inputs at 16px or more so iOS never zooms; hover only where a mouse can hover
  assert.match(css, /\.planner-login__input \{[^}]*font: 500 16px/);
  assert.match(css, /@media \(hover: hover\) and \(pointer: fine\)/);
  assert.doesNotMatch(css.replace(/@media \(hover: hover\) and \(pointer: fine\) \{[\s\S]*?\n\}/g, ''), /:hover/, 'every hover rule is gated');
  assert.doesNotMatch(css, /margin-left|margin-right|padding-left: (?!56px)|text-align: (left|right)/, 'logical properties outside the one ltr password field rule');
  const js = await read('dashboard-login.js');
  const loading = js.slice(js.indexOf('function setSubmitLoading'), js.indexOf('}', js.indexOf('function setSubmitLoading')));
  assert.doesNotMatch(loading, /loginSubmitLabel\.textContent/, 'the label does not change width while loading');
  assert.match(loading, /spinner\.hidden = !isLoading/);
});

test('inline errors use aria-invalid, move focus to the first bad field and keep one generic credential error', async () => {
  const js = await read('dashboard-login.js');
  assert.match(js, /setAttribute\("aria-invalid", "true"\)/);
  assert.match(js, /removeAttribute\("aria-invalid"\)/);
  assert.match(js, /\(errors\.email \? emailInput : passwordInput\)\.focus\(\)/);
  assert.match(js, /const key = signInErrorKey\(error\?\.code\);/);
  assert.match(js, /setStatus\(key, "error"\)/);
  // a wrong password is not a console error; only unexpected failures are
  assert.equal(js.match(/console\.error\(error\)/g)?.length, 1);
});

test('old login stylesheets and the customer motion layer are gone and nothing else loads them', async () => {
  const { access } = await import('node:fs/promises');
  for (const file of ['customer-login-motion.css', 'customer-login-motion.js', 'admin-login.css', 'customer-access.css']) {
    await assert.rejects(access(new URL(`../${file}`, import.meta.url)), `${file} is deleted`);
  }
});

test('field error messages stay short so they fit one line at 320px and nothing below them moves', () => {
  // measured: 30 characters fits one line in both scripts at 320px in the reserved error slot
  for (const lang of ['en', 'ar']) {
    const copy = loginCopy(lang, 'admin');
    for (const key of ['emailRequired', 'emailInvalid']) {
      assert.ok(copy[key].length <= 32, `${lang}.${key} is short enough for one line: "${copy[key]}"`);
    }
  }
});
