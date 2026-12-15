// Album code reset page, opened from the emailed link: photo-bucket-reset.html?bucket=<id>#token=<token>.
// First thing, before sign in or any request: read the token from the fragment and remove it from the address bar and
// history. It then waits in this tab's sessionStorage only (bound to the bucket, 30 minutes) while the owner signs in, and
// is removed from storage as soon as sign in completes. It is sent only in POST bodies, never in a URL, never logged.
function stripFragment() {
  const hash = location.hash;
  if (hash) history.replaceState(null, '', location.pathname + location.search);
  return hash;
}
let fragment = stripFragment();
const { clearResetToken, readResetFragment, saveResetToken, lockErrorText, takeResetToken, previewView, sentText, timeText, words } = await import('./album-lock-copy.js');
const { createCodePad } = await import('./code-pad.js');
const { pickLang } = await import('./lock-screen.js');

const rawId = new URLSearchParams(location.search).get('bucket');
const bucketId = /^[a-zA-Z0-9_-]{1,80}$/.test(rawId || '') ? rawId : null;
function storeLink(hash) {
  try {
    const storage = sessionStorage;
    if (!hash) return storage;
    clearResetToken(storage);
    const value = readResetFragment(hash);
    if (bucketId && value && !saveResetToken(storage, bucketId, value)) return null;
    return storage;
  } catch { return null; }
}
const storage = storeLink(fragment);
fragment = null;

const app = document.getElementById('app');
const albumUrl = bucketId ? `./photo-bucket-manage.html?bucket=${encodeURIComponent(bucketId)}` : './all-events.html';
const LANG_KEY = 'photo-bucket:lang', FINAL = new Set(['OWNER_ONLY', 'NOT_AN_OWNER', 'NO_EMAIL', 'RESET_DISABLED']);
let lang = pickLang(), adapter = null, token = null, preview = null;
// `note` and `blocked` are functions, so a language switch redraws them in the new language.
let blockedCalm = false;
let view = 'checking', step = 'new', next = null, busy = false, note = null, blocked = null, request = null, success = false;
const pad = createCodePad({ lang, onComplete: code => { void onCode(code); } });
const t = () => words(lang);
const q = id => document.getElementById(id);

function paint() {
  const c = t();
  app.setAttribute('aria-busy', String(view === 'checking' || view === 'signin'));
  document.documentElement.lang = lang; document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.title = c.resetTitle; pad.setLang(lang);
  const title = view === 'invalid' ? c.invalidTitle : view === 'missing' ? c.missingTitle : c.resetTitle;
  app.innerHTML = `<nav class="pb-brand" aria-label="Photo Bucket"><a class="pb-back" href="${albumUrl}"><span aria-hidden="true">${lang === 'ar' ? '›' : '‹'}</span> <span id="backText"></span></a><button type="button" class="pb-reset-lang" id="resetLang"></button></nav>
    <section class="pb-reset-card" aria-labelledby="resetTitle"><h1 id="resetTitle" tabindex="-1"></h1><div id="resetBody"></div></section>`;
  q('backText').textContent = c.open; q('resetTitle').textContent = title;
  const toggle = q('resetLang'); toggle.textContent = c.lang; toggle.setAttribute('aria-label', c.langLabel); toggle.lang = lang === 'ar' ? 'en' : 'ar';
  const body = q('resetBody');
  if (view === 'checking' || view === 'signin') body.innerHTML = `<p class="pb-reset-status" role="status">${view === 'signin' ? c.resetSignIn : c.resetChecking}</p>`;
  else if (view === 'missing') { body.innerHTML = '<p id="resetText"></p><a class="pb-button pb-primary" id="openAlbum"></a>'; q('resetText').textContent = c.missingBody; }
  else if (view === 'blocked') { body.innerHTML = `<p class="${blockedCalm ? 'pb-reset-calm' : 'pb-reset-error'}" id="resetText" role="alert"></p><a class="pb-button" id="openAlbum"></a>`; q('resetText').textContent = blocked?.() || ''; }
  else if (view === 'retry') { body.innerHTML = '<p class="pb-reset-error" id="resetText" role="alert"></p><button type="button" class="pb-primary" id="retryPreview"></button>'; q('resetText').textContent = note?.() || c.generic; q('retryPreview').textContent = c.retry; }
  else if (view === 'invalid') {
    body.innerHTML = '<p id="resetText"></p><p class="pb-reset-sent" id="requestText" role="status"></p><div class="pb-reset-actions"><button type="button" class="pb-primary" id="requestNew"></button><a class="pb-button" id="openAlbum"></a></div>';
    q('resetText').textContent = c.linkInvalid; paintRequest();
  } else if (view === 'success') { body.innerHTML = '<p class="pb-reset-done" id="resetText" role="status"></p><a class="pb-button pb-primary" id="openAlbum"></a>'; q('resetText').textContent = c.success; }
  else if (view === 'preview') {
    const { rows, warning } = previewView(preview.owners, lang);
    body.innerHTML = `<h2 class="pb-reset-who">${''}</h2><ul class="pb-reset-owners">${rows.map(() => '<li><span class="pb-reset-owner"></span><small></small></li>').join('')}</ul>
      <p class="pb-reset-warn" id="resetWarn"${warning ? '' : ' hidden'}></p><p class="pb-subtle" id="resetExpires"></p>
      <div class="pb-reset-entry" id="resetEntry"><p class="pb-code-step" id="resetStep"></p><div id="resetPadSlot"></div></div>`;
    body.querySelector('.pb-reset-who').textContent = c.whoTitle;
    body.querySelectorAll('.pb-reset-owners li').forEach((li, i) => { li.classList.toggle('is-new', rows[i].isNew); li.firstChild.textContent = rows[i].label; li.lastChild.textContent = rows[i].note; li.lastChild.hidden = !rows[i].note; });
    q('resetWarn').textContent = warning; q('resetExpires').textContent = c.expires(timeText(preview.expiresAt, lang));
    q('resetPadSlot').append(pad.el); paintEntry();
  }
  const open = q('openAlbum'); if (open) { open.href = albumUrl; open.textContent = c.open; }
}
// Step line and message only: the keypad keeps focus and nothing above it moves.
function paintEntry() {
  if (view !== 'preview' || !q('resetStep')) return;
  const c = t();
  q('resetStep').textContent = busy ? c.saving : step === 'new' ? c.resetStepNew : c.resetStepConfirm;
  q('resetStep').setAttribute('aria-busy', String(busy));
  pad.setMessage(note?.() || '');
}
function paintRequest() {
  const c = t(), text = q('requestText'), button = q('requestNew'); if (!text) return;
  text.textContent = request?.sent ? sentText(request.sentTo, lang) : request?.error ? lockErrorText(request.error, lang) : '';
  text.dataset.kind = request?.error && request.error.code !== 'RESET_DISABLED' ? 'error' : '';
  button.hidden = Boolean(request?.sent || request?.final);
  button.textContent = request?.sending ? c.sending : c.requestNew; button.disabled = Boolean(request?.sending); button.setAttribute('aria-busy', String(Boolean(request?.sending)));
}
function show(next_, { focus = true } = {}) { view = next_; paint(); if (focus) q('resetTitle')?.focus(); }

async function loadPreview() {
  show('checking', { focus: false });
  try { preview = await adapter.resetPreview(bucketId, token); }
  catch (error) { return refused(error); }
  step = 'new'; next = null; note = null; busy = false; pad.setDisabled(false); show('preview');
}
function refused(error) {
  busy = false;
  if (error?.code === 'RESET_LINK_INVALID') { token = null; return show('invalid'); }
  if (FINAL.has(error?.code)) { blockedCalm = error.code === 'RESET_DISABLED'; blocked = () => lockErrorText(error, lang, { action: 'reset' }); return show('blocked'); }
  note = () => lockErrorText(error, lang); show('retry');
}
async function onCode(code) {
  if (busy || view !== 'preview') return;
  const c = t();
  if (step === 'new') { next = code; step = 'confirm'; note = null; pad.setDisabled(false); paintEntry(); pad.focus(); return; }
  if (code !== next) { next = null; step = 'new'; note = () => t().mismatch; pad.setDisabled(false); paintEntry(); pad.shake(); pad.focus(); return; }
  busy = true; note = null; paintEntry();
  try { await adapter.resetLock(bucketId, token, next, preview.ownersVersion); }
  catch (error) {
    busy = false;
    if (error?.code === 'OWNERS_CHANGED' || error?.code === 'CONFLICT') {
      // The list the owner saw is not the list that would get the code: show the new one before asking again. The link is kept.
      await loadPreview();
      if (view === 'preview') { note = () => lockErrorText(error, lang); paintEntry(); }
      return;
    }
    if (error?.code === 'RESET_LINK_INVALID' || FINAL.has(error?.code)) return refused(error);
    // Busy, offline, or a bad code: keep what can be kept and say what happened. Never retried by itself.
    if (error?.code === 'INVALID_CODE') { next = null; step = 'new'; }
    note = () => lockErrorText(error, lang); pad.setDisabled(false); paintEntry(); pad.focus(); return;
  }
  token = null; next = null; success = true;
  show('success');
  setTimeout(() => location.replace(albumUrl), 1500);
}
async function requestNewLink() {
  if (request?.sending) return; // a double tap sends one request
  request = { sending: true }; paintRequest();
  try { const r = await adapter.resetRequest(bucketId); request = { sent: true, sentTo: r?.sentTo || null }; }
  catch (error) { request = { error, final: ['RESET_RATE_LIMITED', 'RESET_DISABLED', 'OWNER_ONLY', 'NOT_AN_OWNER'].includes(error?.code) }; }
  paintRequest(); (q('requestNew')?.hidden ? q('openAlbum') : q('requestNew'))?.focus();
}

app.addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button || button.disabled) return;
  if (button.id === 'resetLang') { lang = lang === 'ar' ? 'en' : 'ar'; try { localStorage.setItem(LANG_KEY, lang); } catch { /* not remembered */ } paint(); q('resetLang').focus(); return; }
  if (button.id === 'requestNew') void requestNewLink();
  if (button.id === 'retryPreview') { if (adapter) void loadPreview(); else location.reload(); }
});
// A second emailed link opened in this same tab only changes the fragment, so the page would never see its token.

function storageBlocked() {
  blocked = () => t().storageBlocked;
  show('blocked');
}
addEventListener('hashchange', () => {
  const hash = stripFragment();
  if (!hash) return;
  if (storeLink(hash)) location.reload();
  else storageBlocked();
});
document.addEventListener('keydown', event => { if (view === 'preview' && !busy && !success) pad.handleKey(event); });

async function start() {
  paint();
  if (!bucketId) return show('missing');
  if (!storage) return storageBlocked();
  try {
    show('signin', { focus: false });
    const { setLoginPage } = await import('./return-link.js');
    setLoginPage('./customer-login.html');
    const { requireOwnerSession } = await import('./auth.js');
    const user = await requireOwnerSession(() => { app.replaceChildren(); });
    const { createOwnerAdapter } = await import('./adapters.js');
    adapter = await createOwnerAdapter(user);
  } catch (error) {
    // Signed out: requireOwnerSession is already taking the owner to sign in, and the token waits in this tab.
    if (/^Sign in/.test(error?.message || '')) return;
    clearResetToken(storage);
    blocked = () => lockErrorText(error, lang) + ' ' + t().missingBody;
    return show('blocked', { focus: false });
  }
  token = takeResetToken(storage, bucketId);
  if (!token) return show('missing');
  if (!adapter.resetPreview) { blockedCalm = true; blocked = () => t().resetDisabled; return show('blocked'); }
  await loadPreview();
}
await start();
