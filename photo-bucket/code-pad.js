// A 4 digit keypad (dots, 3x4 grid of real buttons, delete), the same look as the passcode screen, for the album privacy
// dialog and the reset page. The digits live only in a local array, emptied the moment 4 are handed to onComplete.
// They are never logged, stored or written to the DOM; the live region only says how many are entered.
import { words } from './album-lock-copy.js';

export function createCodePad({ lang = 'en', onComplete = () => {} } = {}) {
  let digits = [], disabled = false, current = lang;
  const el = document.createElement('div');
  el.className = 'pb-pad';
  // The message line sits between the dots and the keys with room for three lines reserved, so an error never moves a key.
  el.innerHTML = `<div class="pb-lock-dots" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
    <p class="pb-code-msg"></p><p class="pb-visually-hidden" role="status" aria-live="polite"></p>
    <div class="pb-lock-pad" dir="ltr">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(d => `<button type="button" class="pb-lock-key" data-digit="${d}">${d}</button>`).join('')}<span aria-hidden="true"></span><button type="button" class="pb-lock-key" data-digit="0">0</button><button type="button" class="pb-lock-key pb-lock-del" data-delete="1">⌫</button></div>`;
  const dots = el.querySelector('.pb-lock-dots'), msgNode = el.querySelector('.pb-code-msg'), liveNode = el.querySelector('[role=status]'), buttons = [...el.querySelectorAll('.pb-lock-pad button')];
  const live = text => { liveNode.textContent = ''; liveNode.textContent = text; };
  const paint = () => { [...dots.children].forEach((dot, i) => dot.classList.toggle('is-on', i < digits.length)); buttons.forEach(b => { b.disabled = disabled; }); };
  function labels() { const c = words(current); buttons.forEach(b => b.setAttribute('aria-label', b.dataset.digit ? c.key(b.dataset.digit) : c.del)); }
  function press(digit) {
    if (disabled || digits.length >= 4) return;
    digits.push(digit); paint(); live(words(current).entered(digits.length));
    if (digits.length === 4) { const code = digits.join(''); digits = []; disabled = true; paint(); onComplete(code); }
  }
  function erase() { if (disabled || !digits.length) return; digits.pop(); paint(); live(digits.length ? words(current).entered(digits.length) : words(current).cleared); }
  el.addEventListener('click', event => {
    const button = event.target.closest('button'); if (!button || button.disabled) return;
    if (button.dataset.digit) press(button.dataset.digit); else if (button.dataset.delete) erase();
  });
  labels(); paint();
  return {
    el,
    // Physical keyboard: digits and Backspace, from anywhere inside the host (dialog or page section).
    handleKey(event) {
      if (event.ctrlKey || event.metaKey || event.altKey || event.target?.closest?.('input,textarea,select')) return;
      if (/^[0-9]$/.test(event.key)) { event.preventDefault(); press(event.key); }
      else if (event.key === 'Backspace') { event.preventDefault(); erase(); }
    },
    clear() { digits = []; paint(); },
    // Shown in the reserved line and announced once through the polite live region.
    setMessage(text = '', { announce = true } = {}) { if (msgNode.textContent === text) return; msgNode.textContent = text; msgNode.dataset.kind = text ? 'error' : ''; if (text && announce) live(text); },
    setDisabled(value) { disabled = Boolean(value); if (disabled) digits = []; paint(); },
    setLang(value) { current = value; labels(); },
    shake() { el.classList.remove('is-shaking'); void el.offsetWidth; el.classList.add('is-shaking'); },
    focus() { (buttons.find(b => !b.disabled) || el).focus?.(); },
    get disabled() { return disabled; },
  };
}
