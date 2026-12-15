// Owner page: "Album privacy" panel (set, change, remove the 4 digit code) and the reset notice banner.
// Only for listed owners who are not admins (bucket.canUnlock); admins never see either. The panel has its own English and
// Arabic text (the rest of the owner page is English only) and shares the language choice with the passcode screen.
import { clock, pickLang } from './lock-screen.js';
import { createCodePad } from './code-pad.js';
import { lockErrorText, noticeText, words, shouldOfferCode, markOfferSeen } from './album-lock-copy.js';

const LANG_KEY = 'photo-bucket:lang';
const RELOAD_CODES = new Set(['CONFLICT', 'ALREADY_LOCKED', 'NOT_LOCKED', 'LOCK_CHANGED']);
const STEPS = { set: ['new', 'confirm'], change: ['current', 'new', 'confirm'], remove: ['current'] };

export function mountAlbumPrivacy({ adapter, panelSlot, noticeSlot, getBucket, ownerUid = '', storage: suppliedStorage, onLockChange = () => {}, onDone = () => {} }) {
  let storage = suppliedStorage;
  if (storage === undefined) { try { storage = globalThis.localStorage; } catch { storage = null; } }
  let lang = pickLang(), flow = null, outTimer = null, noticeFailure = null;
  const panel = document.createElement('section'), banner = document.createElement('div'), dialog = document.createElement('dialog');
  panel.className = 'pb-panel pb-privacy'; panel.id = 'privacyPanel'; panel.setAttribute('aria-labelledby', 'privacyHeading');
  banner.className = 'pb-notice pb-reset-notice'; banner.id = 'resetNotice'; banner.setAttribute('role', 'status'); banner.hidden = true;
  dialog.className = 'pb-dialog pb-code-dialog'; dialog.id = 'codeDialog'; dialog.setAttribute('aria-labelledby', 'codeTitle'); dialog.setAttribute('aria-describedby', 'codeStep');
  const pad = createCodePad({ lang, onComplete: code => { void step(code); } });
  dialog.innerHTML = `<header><h2 id="codeTitle"></h2><button type="button" class="pb-icon-button" id="codeClose">×</button></header>
    <div class="pb-dialog-body"><p class="pb-code-step" id="codeStep"></p><p class="pb-code-warn" id="codeWarn" hidden></p><div id="codePadSlot"></div></div>
    <footer><button type="button" id="codeReload" hidden></button><button type="button" id="codeCancel"></button></footer>`;
  dialog.querySelector('#codePadSlot').append(pad.el);
  const offer = document.createElement('dialog'); offer.className = 'pb-dialog pb-offer-dialog'; offer.id = 'codeOffer'; offer.setAttribute('aria-labelledby', 'offerTitle'); offer.setAttribute('aria-describedby', 'offerBody');
  offer.innerHTML = '<div class="pb-offer"><span class="pb-offer-badge" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.2"/></svg></span><h2 id="offerTitle"></h2><p id="offerBody"></p><div class="pb-offer-actions"><button type="button" class="pb-primary" id="offerSet"></button><button type="button" class="pb-offer-later" id="offerLater"></button></div><p class="pb-offer-hint" id="offerHint"></p></div>'
  panelSlot.append(panel); noticeSlot.append(banner); document.body.append(dialog, offer);
  const q = (root, id) => root.querySelector('#' + id);
  const c = () => words(lang);
  const paintOffer = () => { const t = c(); setDir(offer); q(offer, 'offerTitle').textContent = t.offerTitle; q(offer, 'offerBody').textContent = t.offerBody; q(offer, 'offerHint').textContent = t.offerHint; q(offer, 'offerLater').textContent = t.offerLater; q(offer, 'offerSet').textContent = t.set; };
  const setDir = node => { node.lang = lang; node.dir = lang === 'ar' ? 'rtl' : 'ltr'; };

  function paintPanel() {
    if (getBucket().canUnlock !== true) { panel.hidden = true; return; }
    panel.hidden = false;
    const b = getBucket(), t = c(), on = Boolean(b.locked);
    setDir(panel);
    panel.innerHTML = `<div class="pb-privacy-head"><h2 id="privacyHeading"></h2><button type="button" class="pb-privacy-lang" id="privacyLang"></button></div>
      <p class="pb-privacy-status" data-on="${on}"><span class="pb-privacy-dot" aria-hidden="true"></span><span id="privacyStatus"></span></p>${on ? '' : '<p class="pb-privacy-reminder" id="privacyReminder"></p>'}
      <p class="pb-privacy-intro" id="privacyIntro"></p><ul class="pb-privacy-points">${t.points.map(() => '<li></li>').join('')}</ul>
      <div class="pb-privacy-actions">${on ? '<button type="button" data-flow="change"></button><button type="button" class="pb-danger" data-flow="remove"></button>' : '<button type="button" class="pb-primary" data-flow="set"></button>'}</div>`;
    q(panel, 'privacyHeading').textContent = t.heading; q(panel, 'privacyStatus').textContent = on ? t.statusOn : t.statusOff;
    if (!on) q(panel, 'privacyReminder').textContent = t.reminder;
    q(panel, 'privacyIntro').textContent = on ? t.introOn : t.introOff;
    panel.querySelectorAll('.pb-privacy-points li').forEach((li, i) => { li.textContent = t.points[i]; });
    panel.querySelectorAll('[data-flow]').forEach(btn => { btn.textContent = t[btn.dataset.flow]; });
    const toggle = q(panel, 'privacyLang'); toggle.textContent = t.lang; toggle.setAttribute('aria-label', t.langLabel); toggle.lang = lang === 'ar' ? 'en' : 'ar';
  }
  function paintBanner() {
    const n = getBucket().resetNotice;
    banner.hidden = !n; if (!n) return;
    setDir(banner);
    if (!banner.firstChild) banner.innerHTML = '<p id="resetNoticeText"></p><p class="pb-reset-notice-error" id="resetNoticeError"></p><button type="button" id="resetNoticeDismiss"></button>';
    q(banner, 'resetNoticeText').textContent = noticeText(n, lang, getBucket().locked);
    q(banner, 'resetNoticeError').textContent = noticeFailure?.at === n.at ? lockErrorText(noticeFailure.error, lang) : '';
    q(banner, 'resetNoticeDismiss').textContent = c().dismiss;
  }

  // ---- code dialog ----
  const stepText = () => {
    const t = c(), s = flow.steps[flow.index];
    if (s === 'current') return flow.kind === 'remove' ? t.stepRemove : t.stepCurrent;
    if (s === 'new') return flow.kind === 'change' ? t.stepNewAfterCurrent : t.stepNew;
    return flow.kind === 'change' ? t.stepConfirmNew : t.stepConfirm;
  };
  function paintDialog() {
    if (!flow) return;
    const t = c(); setDir(dialog); pad.setLang(lang);
    q(dialog, 'codeTitle').textContent = t[`${flow.kind}Title`];
    q(dialog, 'codeStep').textContent = flow.busy ? (flow.steps[flow.index] === 'current' && flow.kind === 'change' ? t.checking : t.saving) : stepText();
    q(dialog, 'codeWarn').hidden = flow.kind !== 'remove'; q(dialog, 'codeWarn').textContent = t.removeWarn;
    pad.setMessage(flow.message || '', { announce: !flow.ticking }); // a running countdown is announced once, not every second
    q(dialog, 'codeCancel').textContent = t.cancel; q(dialog, 'codeClose').setAttribute('aria-label', t.close);
    q(dialog, 'codeCancel').disabled = q(dialog, 'codeClose').disabled = Boolean(flow.busy);
    const reload = q(dialog, 'codeReload'); reload.hidden = !flow.reload; reload.textContent = t.reload;
    q(dialog, 'codeStep').setAttribute('aria-busy', String(Boolean(flow.busy)));
  }
  function openFlow(kind) {
    flow = { kind, steps: STEPS[kind], index: 0, current: null, next: null, busy: false, message: '', reload: false, ticking: false };
    clearInterval(outTimer); pad.setDisabled(false); paintDialog();
    if (!dialog.open) dialog.showModal();
    pad.focus();
  }
  function closeFlow() { if (flow?.busy) return; clearInterval(outTimer); flow = null; pad.setDisabled(true); if (dialog.open) dialog.close(); }
  function fail(error, { backTo } = {}) {
    const action = flow.kind === 'set' ? 'set' : undefined;
    flow.busy = false; flow.ticking = false; flow.message = lockErrorText(error, lang, { action }); flow.reload = RELOAD_CODES.has(error?.code);
    if (backTo !== undefined) flow.index = backTo;
    if (error?.code === 'ALBUM_LOCKED_OUT') return lockedOut(Number(error.retryAfter) || 60);
    // Nothing more can be done in this dialog for these: keep the pad off and say why.
    const dead = flow.reload || ['OWNER_ONLY', 'NO_EMAIL', 'NOT_AN_OWNER'].includes(error?.code);
    pad.setDisabled(dead); paintDialog();
    if (error?.code === 'WRONG_CODE') pad.shake();
    if (dead) q(dialog, flow.reload ? 'codeReload' : 'codeCancel').focus(); else pad.focus();
  }
  // Countdown in the message line; the line always holds one sentence, so nothing moves when it changes.
  function lockedOut(seconds) {
    const until = Date.now() + seconds * 1000;
    const tick = () => {
      if (!flow) return clearInterval(outTimer);
      const left = (until - Date.now()) / 1000;
      if (left <= 0) { clearInterval(outTimer); flow.message = ''; flow.ticking = false; pad.setDisabled(false); paintDialog(); pad.focus(); return; }
      flow.message = c().lockedOut(clock(left)); paintDialog(); flow.ticking = true;
    };
    clearInterval(outTimer); pad.setDisabled(true); tick(); outTimer = setInterval(tick, 1000); q(dialog, 'codeCancel').focus();
  }
  async function step(code) {
    if (!flow || flow.busy) return; // one submit per 4 digits, even with fast double taps
    const b = getBucket(), s = flow.steps[flow.index]; flow.message = ''; flow.reload = false;
    if (s === 'new') { flow.next = code; flow.index += 1; pad.setDisabled(false); paintDialog(); pad.focus(); return; }
    if (s === 'confirm' && code !== flow.next) { flow.next = null; flow.index = flow.steps.indexOf('new'); flow.message = c().mismatch; pad.setDisabled(false); paintDialog(); pad.shake(); pad.focus(); return; }
    flow.busy = true; paintDialog();
    try {
      if (s === 'current' && flow.kind === 'change') {
        // Checked before the new code is chosen, so a wrong current code is caught at once. A right code gives its try back.
        await adapter.unlock(b.id, code); flow.current = code; flow.busy = false; flow.index += 1; pad.setDisabled(false); paintDialog(); pad.focus(); return;
      }
      let done;
      if (flow.kind === 'remove') { await adapter.removeLock(b.id, code); done = { locked: false, text: c().removeDone }; }
      else if (flow.kind === 'set') { await adapter.setLock(b.id, flow.next); done = { locked: true, text: c().setDone }; }
      else { await adapter.changeLock(b.id, flow.current, flow.next); done = { locked: true, text: c().changeDone }; }
      flow.busy = false; flow.current = flow.next = null; closeFlow();
      onLockChange(done.locked); paintPanel(); paintBanner(); onDone(done.text);
      panel.querySelector('[data-flow]')?.focus();
    } catch (error) {
      // A refused current code (or a remove) asks for the current code again. Anything else keeps the chosen code and asks
      // only for the confirmation again, so a busy or offline moment does not make the owner start over.
      if (!flow) return;
      const wrongCurrent = ['WRONG_CODE', 'ALBUM_LOCKED_OUT'].includes(error?.code);
      if (flow.kind === 'remove' || s === 'current' || (flow.kind === 'change' && wrongCurrent)) { flow.current = flow.next = null; fail(error, { backTo: 0 }); }
      else fail(error);
    }
  }

  panel.addEventListener('click', event => {
    const btn = event.target.closest('button'); if (!btn) return;
    if (btn.id === 'privacyLang') { lang = lang === 'ar' ? 'en' : 'ar'; try { localStorage.setItem(LANG_KEY, lang); } catch { /* not remembered */ } paintPanel(); paintBanner(); q(panel, 'privacyLang').focus(); return; }
    if (btn.dataset.flow) openFlow(btn.dataset.flow);
  });
  dialog.addEventListener('click', event => {
    const btn = event.target.closest('button'); if (!btn || btn.disabled) return;
    if (btn.id === 'codeCancel' || btn.id === 'codeClose') closeFlow();
    if (btn.id === 'codeReload') location.reload();
  });
  dialog.addEventListener('keydown', event => { if (flow && !flow.busy) pad.handleKey(event); });
  dialog.addEventListener('cancel', event => { if (flow?.busy) event.preventDefault(); else { event.preventDefault(); closeFlow(); } });
  dialog.addEventListener('close', () => { clearInterval(outTimer); flow = null; pad.setDisabled(true); });
  offer.addEventListener('click', event => { const btn = event.target.closest('button'); if (btn?.id === 'offerSet') { offer.close(); openFlow('set'); } else if (btn?.id === 'offerLater') { offer.close(); panel.querySelector('[data-flow="set"]')?.focus(); } });
  offer.addEventListener('cancel', event => { event.preventDefault(); offer.close(); panel.querySelector('[data-flow="set"]')?.focus(); });
  banner.addEventListener('click', async event => {
    const btn = event.target.closest('#resetNoticeDismiss'); if (!btn || btn.disabled) return;
    const n = getBucket().resetNotice; if (!n) return;
    noticeFailure = null; btn.disabled = true; btn.setAttribute('aria-busy', 'true'); q(banner, 'resetNoticeError').textContent = '';
    try {
      const r = await adapter.ackNotice(getBucket().id, n.at);
      getBucket().resetNotice = r?.resetNotice || null; paintBanner();
      if (banner.hidden) document.getElementById('eventName')?.focus?.();
    } catch (error) { noticeFailure = { at: n.at, error }; paintBanner(); }
    finally { btn.disabled = false; btn.removeAttribute('aria-busy'); }
  });
  paintPanel(); paintBanner();
  if (storage && shouldOfferCode({ uid: ownerUid, bucket: getBucket(), storage }) && markOfferSeen({ uid: ownerUid, bucketId: getBucket().id, storage })) { paintOffer(); offer.showModal(); q(offer, 'offerSet').focus(); }
  return {
    // The owner page re-reads the bucket now and then; another owner may have set or removed the code meanwhile.
    update() { if (getBucket().canUnlock !== true) panel.hidden = true; if (offer.open && (getBucket().locked || getBucket().canUnlock !== true)) offer.close(); if (!flow) paintPanel(); paintBanner(); },
    destroy() { clearInterval(outTimer); panel.remove(); banner.remove(); dialog.remove(); offer.remove(); },
  };
}
