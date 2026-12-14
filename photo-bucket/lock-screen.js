// Full-screen album passcode screen for the owner page (iPhone style: 4 dots and a 3x4 keypad).
// The typed digits live only in a local array that is emptied after every submit. They are never logged, stored or put in the DOM.
export const FORGOT_CODE_ENABLED = false; // Another worker wires #forgotCodeButton; until then it stays hidden.
const LANG_KEY = 'photo-bucket:lang';
const COPY = {
  en: {
    title: 'Enter album code', hint: 'This album is locked by its owner.', dots: 'Code entry', entered: n => `${n} of 4 entered`, empty: 'Code cleared',
    key: d => `Digit ${d}`, del: 'Delete last digit', wrong: n => n === 1 ? 'Wrong code, 1 try left' : `Wrong code, ${n} tries left`, wrongNoCount: 'Wrong code',
    lockedOut: 'Too many wrong codes. Try again when the timer ends.', lockedOutSr: t => `Too many wrong codes. Try again in ${t}.`, again: 'You can try again now.', checking: 'Checking…',
    network: 'Could not reach the service. Check your connection and try again.', generic: 'Something went wrong. Try again.', forgot: 'Forgot code?', lang: 'العربية', langLabel: 'Switch to Arabic',
  },
  ar: {
    title: 'أدخل رمز الألبوم', hint: 'هذا الألبوم مقفل من قبل مالكه.', dots: 'إدخال الرمز', entered: n => `تم إدخال ${n} من 4`, empty: 'تم مسح الرمز',
    key: d => `الرقم ${d}`, del: 'حذف آخر رقم', wrong: n => n === 1 ? 'الرمز خاطئ، بقيت محاولة واحدة' : `الرمز خاطئ، بقيت ${n} محاولات`, wrongNoCount: 'الرمز خاطئ',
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
const spokenTime = (seconds, lang) => { const m = Math.floor(seconds / 60), s = Math.ceil(seconds % 60); return lang === 'ar' ? `${m} دقيقة و${s} ثانية` : `${m} min ${s} s`; };

// unlock(code) must resolve on success and reject with error.code WRONG_CODE (triesLeft) or ALBUM_LOCKED_OUT (retryAfter).
// Resolves with true after the screen is gone.
export function showPasscode({ unlock, lockedOutUntil = 0, root = document.getElementById('app') } = {}) {
  return new Promise(resolve => {
    let lang = pickLang(), digits = [], busy = false, outUntil = Number(lockedOutUntil) > Date.now() ? Number(lockedOutUntil) : 0, timer = null, tries = null;
    const previous = document.activeElement;
    const screen = document.createElement('div');
    screen.id = 'lockScreen'; screen.className = 'pb-lock'; screen.setAttribute('role', 'dialog'); screen.setAttribute('aria-modal', 'true'); screen.setAttribute('aria-labelledby', 'lockTitle'); screen.tabIndex = -1;
    screen.innerHTML = `<div class="pb-lock-panel"><button type="button" class="pb-lock-lang" id="lockLang"></button>
      <h1 id="lockTitle"></h1><p class="pb-lock-hint" id="lockHint"></p>
      <div class="pb-lock-dots" id="lockDots" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
      <p class="pb-lock-msg" id="lockMsg"></p><p class="pb-lock-timer" id="lockTimer" aria-hidden="true"></p><p class="pb-visually-hidden" id="lockLive" role="status" aria-live="polite"></p>
      <div class="pb-lock-pad" dir="ltr" id="lockPad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(d => `<button type="button" class="pb-lock-key" data-digit="${d}">${d}</button>`).join('')}<span aria-hidden="true"></span><button type="button" class="pb-lock-key" data-digit="0">0</button><button type="button" class="pb-lock-key pb-lock-del" id="lockDel">⌫</button></div>
      <button type="button" class="pb-lock-forgot" id="forgotCodeButton"${FORGOT_CODE_ENABLED ? '' : ' hidden'}></button></div>`;
    const $ = id => screen.querySelector('#' + id), keys = () => [...screen.querySelectorAll('button:not([hidden])')];
    const live = text => { const node = $('lockLive'); node.textContent = ''; node.textContent = text; };
    const t = () => COPY[lang];
    function paintText() {
      const c = t();
      screen.lang = lang; screen.dir = lang === 'ar' ? 'rtl' : 'ltr';
      $('lockTitle').textContent = c.title; $('lockHint').textContent = c.hint;
      screen.querySelectorAll('[data-digit]').forEach(b => b.setAttribute('aria-label', c.key(b.dataset.digit)));
      $('lockDel').setAttribute('aria-label', c.del); $('forgotCodeButton').textContent = c.forgot;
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
      const seconds = (outUntil - Date.now()) / 1000;
      setMessage(t().lockedOut, 'error'); live(t().lockedOutSr(spokenTime(seconds, lang)));
      timer = setInterval(() => {
        if (outUntil > Date.now()) { paintState(); return; }
        clearInterval(timer); timer = null; outUntil = 0; digits = []; paintDots(); paintState(); setMessage('', ''); live(t().again); focusFirst();
      }, 1000);
    }
    function focusFirst() { const first = keys().find(b => !b.disabled && b.dataset.digit) || keys().find(b => !b.disabled); (first || screen).focus(); }
    async function submit() {
      const code = digits.join(''); busy = true; paintState(); setMessage(t().checking, 'info');
      try { await unlock(code); }
      catch (error) {
        busy = false; digits = []; paintDots();
        if (error?.code === 'ALBUM_LOCKED_OUT') { outUntil = Date.now() + Math.max(1, Number(error.retryAfter) || 60) * 1000; startCountdown(); screen.focus(); return; }
        if (error?.code === 'WRONG_CODE') {
          tries = Number.isInteger(error.triesLeft) ? error.triesLeft : null;
          const text = tries === null ? t().wrongNoCount : t().wrong(tries);
          setMessage(text, 'error'); live(text); paintState(); focusFirst();
          screen.classList.remove('is-shaking'); void screen.offsetWidth; screen.classList.add('is-shaking');
          return;
        }
        const text = error?.network ? t().network : t().generic; setMessage(text, 'error'); live(text); paintState(); focusFirst(); return;
      }
      finish();
    }
    function press(digit) {
      if (busy || outUntil > Date.now() || digits.length >= 4) return;
      if (digits.length === 0) { setMessage('', ''); screen.classList.remove('is-shaking'); }
      digits.push(digit); paintDots(); live(t().entered(digits.length));
      if (digits.length === 4) void submit();
    }
    function erase() { if (busy || outUntil > Date.now() || !digits.length) return; digits.pop(); paintDots(); live(digits.length ? t().entered(digits.length) : t().empty); }
    function onKey(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^[0-9]$/.test(event.key)) { event.preventDefault(); press(event.key); }
      else if (event.key === 'Backspace') { event.preventDefault(); erase(); }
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
      else if (button === $('lockLang')) { lang = lang === 'ar' ? 'en' : 'ar'; try { localStorage.setItem(LANG_KEY, lang); } catch { /* not remembered */ } paintText(); if (outUntil > Date.now()) startCountdown(); else if (tries !== null && $('lockMsg').dataset.kind === 'error') setMessage(t().wrong(tries), 'error'); }
    });
    document.body.append(screen); root?.setAttribute('inert', ''); root?.setAttribute('aria-hidden', 'true');
    document.addEventListener('keydown', onKey, true);
    paintText(); paintDots(); startCountdown(); focusFirst();
  });
}
