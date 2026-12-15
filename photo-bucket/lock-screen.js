// Full-screen album passcode screen for the owner page (iPhone style: 4 dots and a 3x4 keypad).
// The typed digits live only in a local array that is emptied after every submit. They are never logged, stored or put in the DOM.
// Always offer recovery on the keypad. The backend decides availability on each request.
import { isolate, lockErrorText, sentText, settleWithin, words } from './album-lock-copy.js';
const LANG_KEY = 'photo-bucket:lang';
const COPY = {
  en: {
    title: 'Enter album code', hint: 'This album is locked by its owner.', dots: 'Code entry', entered: n => `${n} of 4 entered`, empty: 'Code cleared',
    key: d => `Digit ${d}`, del: 'Delete last digit', wrong: n => n === 1 ? 'Wrong code, 1 try left' : `Wrong code, ${n} tries left`, wrongNoCount: 'Wrong code',
    lockedOut: 'Too many wrong codes. Try again when the timer ends.', lockedOutSr: t => `Too many wrong codes. Try again in ${t}.`, again: 'You can try again now.', checking: 'Checking…',
    network: 'Could not reach the service. Check your connection and try again.', generic: 'Something went wrong. Try again.', forgot: 'Forgot code?', lang: 'العربية', langLabel: 'Switch to Arabic',
  },
  ar: {
    title: 'أدخل رمز الألبوم', hint: 'هذا الألبوم مقفل من قبل مالكه.', dots: 'إدخال الرمز', entered: n => `تم إدخال ${isolate(n)} من \u20684\u2069`, empty: 'تم مسح الرمز',
    key: d => `الرقم ${isolate(d)}`, del: 'حذف آخر رقم', wrong: n => n === 1 ? 'الرمز خاطئ، بقيت محاولة واحدة' : `الرمز خاطئ، بقيت ${isolate(n)} محاولات`, wrongNoCount: 'الرمز خاطئ',
    lockedOut: 'محاولات خاطئة كثيرة. حاول مجددا عند انتهاء المؤقت.', lockedOutSr: t => `محاولات خاطئة كثيرة. حاول مجددا بعد ${t}.`, again: 'يمكنك المحاولة الآن.', checking: 'جار التحقق…',
    network: 'تعذر الاتصال بالخدمة. تحقق من الإنترنت وحاول مجددا.', generic: 'حدث خطأ. حاول مجددا.', forgot: 'نسيت الرمز؟', lang: 'English', langLabel: 'التبديل إلى الإنجليزية',
  },
};
export function pickLang() {
  const attr = (document.documentElement.lang || '').toLowerCase();
  if (attr.startsWith('ar')) return 'ar';
  try { for (const key of [LANG_KEY, 'qd-partners-lang', 'qd-templates-lang']) { const saved = localStorage.getItem(key); if (saved === 'ar' || saved === 'en') return saved; } } catch { /* storage blocked */ }
  return (navigator.language || '').toLowerCase().startsWith('ar') ? 'ar' : 'en';
}
export const clock = seconds => { const s = Math.max(0, Math.ceil(seconds)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const spokenTime = (seconds, lang) => { const m = Math.floor(seconds / 60), s = Math.ceil(seconds % 60); return lang === 'ar' ? `${isolate(m)} دقيقة و${isolate(s)} ثانية` : `${m} min ${s} s`; };

// unlock(code) must resolve on success and reject with error.code WRONG_CODE (triesLeft) or ALBUM_LOCKED_OUT (retryAfter).
// requestReset() asks the backend to email a reset link and resolves with { sentTo }. lockedOutUntil may be a number or a
// promise: the keypad shows at once and a lockout that arrives within 3 s is applied then, so a slow check never blocks it.
// Resolves with true after the screen is gone.
export function showPasscode({ photoCount, unlock, requestReset, lockedOutUntil = 0, root = document.getElementById('app') } = {}) {
  return new Promise(resolve => {
    const lateLockout = lockedOutUntil && typeof lockedOutUntil.then === 'function' ? lockedOutUntil : null;
    let lang = pickLang(), digits = [], busy = false, outUntil = !lateLockout && Number(lockedOutUntil) > Date.now() ? Number(lockedOutUntil) : 0, timer = null, lastError = null, forgot = null, sending = false;
    const previous = document.activeElement;
    const screen = document.createElement('div');
    screen.id = 'lockScreen'; screen.className = 'pb-lock'; screen.setAttribute('role', 'dialog'); screen.setAttribute('aria-modal', 'true'); screen.setAttribute('aria-labelledby', 'lockTitle'); screen.tabIndex = -1;
    screen.innerHTML = `<div class="pb-lock-panel"><button type="button" class="pb-lock-lang" id="lockLang"></button>
      <h1 id="lockTitle"></h1><p class="pb-lock-hint" id="lockHint"></p>
      <div class="pb-lock-dots" id="lockDots" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
      <p class="pb-lock-msg" id="lockMsg"></p><p class="pb-lock-timer" id="lockTimer" aria-hidden="true"></p><p class="pb-visually-hidden" id="lockLive" role="status" aria-live="polite"></p>
      <div class="pb-lock-pad" dir="ltr" id="lockPad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(d => `<button type="button" class="pb-lock-key" data-digit="${d}">${d}</button>`).join('')}<span aria-hidden="true"></span><button type="button" class="pb-lock-key" data-digit="0">0</button><button type="button" class="pb-lock-key pb-lock-del" id="lockDel">⌫</button></div>
      <button type="button" class="pb-lock-forgot" id="forgotCodeButton"${requestReset ? '' : ' hidden'}></button>
      <section class="pb-lock-forgot-view" id="lockForgot" aria-labelledby="forgotTitle" hidden><h2 id="forgotTitle" tabindex="-1"></h2><p id="forgotText"></p>
      <div class="pb-lock-actions"><button type="button" class="pb-lock-send" id="forgotSend"></button><button type="button" class="pb-lock-back" id="forgotBack"></button></div></section></div>`;
    const $ = id => screen.querySelector('#' + id), keys = () => [...screen.querySelectorAll('button')].filter(b => !b.closest('[hidden]'));
    const live = text => { const node = $('lockLive'); node.textContent = ''; node.textContent = text; };
    const t = () => COPY[lang];
    function paintText() {
      const c = t();
      screen.lang = lang; screen.dir = lang === 'ar' ? 'rtl' : 'ltr';
      $('lockTitle').textContent = c.title;
      const count = lang === 'ar' ? `${isolate(photoCount)} صورة في هذا الألبوم`
        : `${photoCount} photo${photoCount === 1 ? '' : 's'} in this album`;
      $('lockHint').textContent = Number.isSafeInteger(photoCount) && photoCount >= 0 ? count : c.hint;
      screen.querySelectorAll('[data-digit]').forEach(b => b.setAttribute('aria-label', c.key(b.dataset.digit)));
      $('lockDel').setAttribute('aria-label', c.del); $('forgotCodeButton').textContent = c.forgot;
      $('forgotCodeButton').hidden = !requestReset || Boolean(forgot);
      paintForgot();
      const toggle = $('lockLang'); toggle.textContent = c.lang; toggle.setAttribute('aria-label', c.langLabel); toggle.lang = lang === 'ar' ? 'en' : 'ar';
    }
    function paintDots() { [...$('lockDots').children].forEach((dot, i) => dot.classList.toggle('is-on', i < digits.length)); }
    function setMessage(text, kind) { const m = $('lockMsg'); m.textContent = text || ''; m.dataset.kind = kind || ''; }
    function paintState() {
      const out = outUntil > Date.now();
      screen.querySelectorAll('#lockPad button').forEach(b => { b.disabled = out || busy; });
      $('lockTimer').textContent = out ? clock((outUntil - Date.now()) / 1000) : '';
      $('lockPad').classList.toggle('is-out', out);
    }
    function startCountdown() {
      clearInterval(timer);
      const out = outUntil > Date.now();
      paintState();
      if (!out) return;
      lastError = null;
      const seconds = (outUntil - Date.now()) / 1000;
      setMessage(t().lockedOut, 'error'); live(t().lockedOutSr(spokenTime(seconds, lang)));
      timer = setInterval(() => {
        if (outUntil > Date.now()) { paintState(); return; }
        clearInterval(timer); timer = null; outUntil = 0; digits = []; paintDots(); paintState(); setMessage('', ''); live(t().again); if (!forgot) focusFirst();
      }, 1000);
    }
    function focusFirst() { const first = keys().find(b => !b.disabled && b.dataset.digit) || keys().find(b => !b.disabled); (first || screen).focus(); }
    function paintError() {
      const text = lockErrorText(lastError, lang);
      setMessage(text, 'error'); live(text);
    }
    async function submit() {
      const code = digits.join(''); busy = true; paintState(); setMessage(t().checking, 'info');
      try { await unlock(code); }
      catch (error) {
        busy = false; digits = []; paintDots();
        if (error?.code === 'ALBUM_LOCKED_OUT') { outUntil = Date.now() + Math.max(1, Number(error.retryAfter) || 60) * 1000; startCountdown(); screen.focus(); return; }
        lastError = error ?? {};
        paintError(); paintState(); focusFirst();
        if (error?.code === 'WRONG_CODE') {
          screen.classList.remove('is-shaking'); void screen.offsetWidth; screen.classList.add('is-shaking');
        }
        return;
      }
      finish();
    }
    // Forgot code: a second view inside the same screen. States: intro, sending, sent, refused (rate limit, switched off, error).
    function paintForgot() {
      const view = $('lockForgot'), c = words(lang); view.hidden = !forgot;
      for (const id of ['lockDots', 'lockMsg', 'lockTimer', 'lockPad', 'lockHint']) $(id).hidden = Boolean(forgot);
      if (!forgot) return;
      $('forgotTitle').textContent = c.forgotTitle; $('forgotBack').textContent = c.back;
      $('forgotText').textContent = forgot.state === 'sent' ? sentText(forgot.sentTo, lang) : forgot.error ? lockErrorText(forgot.error, lang) : c.forgotBody;
      // Switched off is not the owner's fault: plain text, not the error colour.
      $('forgotText').dataset.kind = !forgot.error ? '' : forgot.error.code === 'RESET_DISABLED' ? 'calm' : 'error';
      const send = $('forgotSend'); send.hidden = forgot.state === 'sent' || forgot.state === 'final';
      send.textContent = sending ? c.sending : c.send; send.disabled = sending; send.setAttribute('aria-busy', String(sending));
    }
    function openForgot() { forgot = { state: 'intro' }; paintText(); live(words(lang).forgotBody); $('forgotTitle').focus(); }
    function closeForgot() { forgot = null; paintText(); paintState(); focusFirst(); }
    async function sendReset() {
      if (sending || !forgot) return; // a double tap sends one request
      const active = forgot;
      sending = true; forgot.error = null; paintForgot();
      try { const r = await requestReset(); if (forgot !== active) return; forgot = { state: 'sent', sentTo: r?.sentTo || null }; }
      catch (error) {
        if (forgot !== active) return;
        // Never retried by itself: a rate limit says when to ask again, and a switched off feature points to support.
        forgot = { state: ['RESET_DISABLED', 'RESET_RATE_LIMITED'].includes(error?.code) ? 'final' : 'intro', error };
      }
      finally { sending = false; if (forgot && forgot !== active && screen.isConnected) paintForgot(); }
      if (!screen.isConnected || !forgot) return;
      paintText(); live($('forgotText').textContent); (forgot.state === 'intro' ? $('forgotSend') : $('forgotBack')).focus();
    }
    function press(digit) {
      if (forgot || busy || outUntil > Date.now() || digits.length >= 4) return;
      if (digits.length === 0) { lastError = null; setMessage('', ''); screen.classList.remove('is-shaking'); }
      digits.push(digit); paintDots(); live(t().entered(digits.length));
      if (digits.length === 4) void submit();
    }
    function erase() { if (forgot || busy || outUntil > Date.now() || !digits.length) return; digits.pop(); paintDots(); live(digits.length ? t().entered(digits.length) : t().empty); }
    function onKey(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^[0-9]$/.test(event.key)) { event.preventDefault(); press(event.key); }
      else if (event.key === 'Backspace') { event.preventDefault(); erase(); }
      else if (event.key === 'Escape' && forgot && !sending) { event.preventDefault(); closeForgot(); }
      else if (event.key === 'Tab') {
        const list = keys().filter(b => !b.disabled);
        if (!list.length) { event.preventDefault(); screen.focus(); return; }
        const i = list.indexOf(document.activeElement);
        if (event.shiftKey && (i <= 0)) { event.preventDefault(); list[list.length - 1].focus(); }
        else if (!event.shiftKey && (i === list.length - 1 || i === -1)) { event.preventDefault(); list[0].focus(); }
      }
    }
    function finish() {
      clearInterval(timer); digits = [];
      document.removeEventListener('keydown', onKey, true);
      screen.remove(); root?.removeAttribute('inert'); root?.removeAttribute('aria-hidden');
      try { if (previous?.isConnected) previous.focus(); } catch { /* focus target gone */ }
      resolve(true);
    }
    screen.addEventListener('click', event => {
      const button = event.target.closest('button'); if (!button || button.disabled) return;
      if (button.dataset.digit) press(button.dataset.digit); else if (button === $('lockDel')) erase();
      else if (button === $('forgotCodeButton')) openForgot();
      else if (button === $('forgotSend')) void sendReset();
      else if (button === $('forgotBack')) closeForgot();
      else if (button === $('lockLang')) { lang = lang === 'ar' ? 'en' : 'ar'; try { localStorage.setItem(LANG_KEY, lang); } catch { /* not remembered */ } paintText(); if (outUntil > Date.now()) startCountdown(); else if (busy) setMessage(t().checking, 'info'); else if (lastError) paintError(); }
    });
    document.body.append(screen); root?.setAttribute('inert', ''); root?.setAttribute('aria-hidden', 'true');
    document.addEventListener('keydown', onKey, true);
    paintText(); paintDots(); startCountdown(); focusFirst();
    // L7: a lockout that arrives late (the bucket read on a 423) is applied when it lands, if it lands within 3 s.
    if (lateLockout) void settleWithin(lateLockout, 3000, 0).then(until => {
      if (!screen.isConnected || busy || !(Number(until) > Date.now())) return;
      outUntil = Number(until); digits = []; paintDots(); startCountdown(); if (!forgot) screen.focus();
    });
  });
}
