// Album code words and small pure helpers (no DOM), shared by the owner page, the passcode screen and the reset page.
// Keep addresses left to right even when the first letter is Arabic. Isolate other embedded values by content.
const iso = text => `\u2066${text}\u2069`;
export const isolate = text => `\u2068${text}\u2069`;
const COPY = {
  en: {
    heading: 'Album privacy', statusOff: 'Code is off', statusOn: 'Code is on', lang: 'العربية', langLabel: 'Switch to Arabic',
    offerTitle: 'Keep this album private?', offerBody: 'Add a 4 digit code so only you and the other owners of this album can see the photos. It takes a few seconds.', offerLater: 'Not now', offerHint: 'You can add it any time in Album privacy.', reminder: 'No code yet. You can add one here any time.',
    introOff: 'Add a 4 digit code so only you and the other owners of this album can see the photos.',
    introOn: 'Your photos are private. Owners who were linked when the code was set can open the album with it.',
    points: [
      'QD Events admins and staff never see your photos. The code adds a second lock, so even someone signed in to an owner account needs it.',
      'Guests can still add photos and see only their own.',
      'Forgot it? We email a reset link to the person who set the code. Anyone who can open that inbox can reset it, so keep that email account safe.',
    ],
    set: 'Set a code', change: 'Change code', remove: 'Remove code', cancel: 'Cancel', close: 'Close',
    setTitle: 'Set album code', changeTitle: 'Change album code', removeTitle: 'Remove album code',
    stepNew: 'Choose a 4 digit code', stepConfirm: 'Enter the same code again', stepCurrent: 'Enter your current code',
    stepNewAfterCurrent: 'Choose a new code', stepConfirmNew: 'Enter the new code again', stepRemove: 'Enter your current code to remove it',
    removeWarn: 'Without a code, anyone signed in to an owner account of this album can see the photos.',
    mismatch: 'The codes did not match. Choose a code again.', checking: 'Checking…', saving: 'Saving…',
    setDone: 'Album code is on. Keep it somewhere safe.', changeDone: 'Album code changed.', removeDone: 'Album code removed.',
    dots: 'Code entry', entered: n => `${n} of 4 entered`, cleared: 'Code cleared', key: d => `Digit ${d}`, del: 'Delete last digit',
    // errors
    wrong: n => n === 0 ? 'Wrong code. No tries left for now.' : n === 1 ? 'Wrong code, 1 try left' : `Wrong code, ${n} tries left`, wrongNoCount: 'Wrong code',
    lockedOut: wait => `Too many wrong codes. Try again in ${wait}.`, lockedOutNoTime: 'Too many wrong codes. Try again later.',
    busy: 'Still checking an earlier try. Wait a second and try again.',
    rateLimited: wait => `Too many requests. Try again in ${wait}.`, rateLimitedNoTime: 'Too many requests. Wait a moment and try again.',
    ownerOnly: 'Only owners who held the code when it was set can do this. QD staff accounts cannot.',
    ownerOnlySet: 'Only the album owner can set a code. QD staff accounts cannot.',
    ownerOnlyReset: 'QD staff accounts cannot reset an album code. Sign in with the album owner account.',
    noEmail: 'Your account has no email address, so a forgotten code could not be reset. Ask QD support to add one, then try again.',
    conflict: 'Something changed at the same time. Reload the page and try again.',
    alreadyLocked: 'This album already has a code. Reload the page to see it.',
    notLocked: 'This album no longer has a code. Reload the page.',
    lockChanged: 'The album code just changed. Reload the page and try again.',
    invalidRequest: 'The request was incomplete. Reload the page and try again.',
    albumLocked: 'Enter the album code to continue.', frozen: 'This album is paused. Contact QD support.',
    invalidCode: 'The code must be 4 digits.', notOwner: 'This account is not an owner of this album.',
    network: 'Could not reach the service. Check your connection and try again.', generic: 'Something went wrong. Try again.',
    resetDisabled: 'Resetting the code by email is not available right now. Contact QD support and we will help you.',
    resetRateLimited: wait => `Several reset links were requested in the last hour. Check your inbox, or ask again in ${wait}.`,
    resetRateLimitedNoTime: 'Several reset links were requested in the last hour. Check your inbox, or ask again later.',
    linkInvalid: 'This link has expired or was already used. Links work once, for 30 minutes.',
    ownersChanged: 'The owners of this album changed. Check the list again before you set the code.',
    seconds: n => n === 1 ? '1 second' : `${n} seconds`, minutes: n => n === 1 ? '1 minute' : `${n} minutes`, hours: n => n === 1 ? '1 hour' : `${n} hours`,
    // forgot code (keypad)
    forgot: 'Forgot code?', forgotTitle: 'Reset the code by email',
    forgotBody: 'We will email a reset link to the person who set this code. The link works once, for 30 minutes, and you need to be signed in as an owner to use it.',
    send: 'Send the reset link', sending: 'Sending…', back: 'Back to the keypad',
    sent: to => `If this album has a code, we are sending a reset link to ${iso(to)}. It works for 30 minutes.`,
    sentUnknown: 'If this album has a code, we are sending a reset link to the email of the person who set it. It works for 30 minutes.',
    spam: 'If it does not arrive in a few minutes, check spam or ask again.', resetUnavailable: 'Forgot the code? Contact QD support.',
    // reset page
    resetTitle: 'Set a new album code', resetChecking: 'Checking your reset link…', resetSignIn: 'Sign in to continue…',
    whoTitle: 'These owners will open the album with the new code',
    you: email => email ? `You (${iso(email)})` : 'You', setter: email => email ? `The owner who set the code (${iso(email)})` : 'The owner who set the code',
    othersHad: n => n === 1 ? 'One other owner who already had the code' : `${n} other owners who already had the code`,
    othersNew: n => n === 1 ? 'One owner who did not have the code before' : `${n} owners who did not have the code before`,
    youNew: 'You did not have the code before.',
    newWarn: n => n === 1 ? 'One owner did not have the code before. They will open the album with the new code too.' : `${n} owners did not have the code before. They will open the album with the new code too.`,
    expires: time => `This link works until ${time}.`,
    resetStepNew: 'Choose a new 4 digit code', resetStepConfirm: 'Enter the new code again',
    success: 'Your new code is set. Opening your album…', open: 'Open my album', startOver: 'Start again',
    invalidTitle: 'This link no longer works', invalidBody: 'Reset links work once, for 30 minutes. A newer link or a code change also stops older links.',
    requestNew: 'Send a new link', missingTitle: 'No reset link found',
    missingBody: 'Open the link from the email again. If it still does not work, ask for a new link from the album code screen.',
    retry: 'Try again', reload: 'Reload',
    // notice
    byEmail: date => `Your album code was reset by email on ${date}.`,
    bySupport: date => `Your album code was reset by QD support on ${date}.`,
    supportPrompt: 'Set a new code.',
    storageBlocked: 'Allow this site to use browser storage, then reopen the reset link from your email.',
    emailExtra: 'If this was not you or another owner, set a new code and secure your email account.',
    dismiss: 'Got it', dismissFailed: 'Could not hide this notice. Try again.',
  },
  ar: {
    heading: 'خصوصية الألبوم', statusOff: 'الرمز غير مفعل', statusOn: 'الرمز مفعل', lang: 'English', langLabel: 'التبديل إلى الإنجليزية',
    offerTitle: 'هل تريد إبقاء هذا الألبوم خاصا؟', offerBody: 'أضف رمزا من ⁨4⁩ أرقام حتى لا يرى الصور إلا أنت وباقي مالكي هذا الألبوم. يستغرق ذلك ثواني قليلة.', offerLater: 'ليس الآن', offerHint: 'يمكنك إضافته في أي وقت من خصوصية الألبوم.', reminder: 'لا يوجد رمز بعد. يمكنك إضافة رمز هنا في أي وقت.',
    introOff: 'أضف رمزا من \u20684\u2069 أرقام حتى لا يرى الصور إلا أنت وباقي مالكي هذا الألبوم.',
    introOn: 'صورك خاصة. يستطيع المالكون الذين كانوا مرتبطين بالألبوم عند وضع الرمز فتحه به.',
    points: [
      'لا يرى مسؤولو وفريق QD Events صورك أبدا. يضيف الرمز قفلا ثانيا، فحتى من يدخل إلى حساب مالك يحتاج إليه.',
      'يستطيع الضيوف إضافة الصور ورؤية صورهم فقط.',
      'نسيت الرمز؟ نرسل رابط إعادة تعيين إلى بريد الشخص الذي وضع الرمز. أي شخص يستطيع فتح ذلك البريد يستطيع إعادة تعيين الرمز، لذلك حافظ على أمان حساب البريد.',
    ],
    set: 'وضع رمز', change: 'تغيير الرمز', remove: 'إزالة الرمز', cancel: 'إلغاء', close: 'إغلاق',
    setTitle: 'وضع رمز للألبوم', changeTitle: 'تغيير رمز الألبوم', removeTitle: 'إزالة رمز الألبوم',
    stepNew: 'اختر رمزا من \u20684\u2069 أرقام', stepConfirm: 'أدخل الرمز نفسه مرة أخرى', stepCurrent: 'أدخل الرمز الحالي',
    stepNewAfterCurrent: 'اختر رمزا جديدا', stepConfirmNew: 'أدخل الرمز الجديد مرة أخرى', stepRemove: 'أدخل الرمز الحالي لإزالته',
    removeWarn: 'بدون رمز، يستطيع أي شخص مسجل الدخول بحساب مالك لهذا الألبوم رؤية الصور.',
    mismatch: 'الرمزان غير متطابقين. اختر رمزا من جديد.', checking: 'جار التحقق…', saving: 'جار الحفظ…',
    setDone: 'تم تفعيل رمز الألبوم. احفظه في مكان آمن.', changeDone: 'تم تغيير رمز الألبوم.', removeDone: 'تمت إزالة رمز الألبوم.',
    dots: 'إدخال الرمز', entered: n => `تم إدخال ${isolate(n)} من \u20684\u2069`, cleared: 'تم مسح الرمز', key: d => `الرقم ${isolate(d)}`, del: 'حذف آخر رقم',
    wrong: n => n === 0 ? 'الرمز خاطئ. لم تبق محاولات الآن.' : n === 1 ? 'الرمز خاطئ، بقيت محاولة واحدة' : `الرمز خاطئ، بقيت ${isolate(n)} محاولات`, wrongNoCount: 'الرمز خاطئ',
    lockedOut: wait => `محاولات خاطئة كثيرة. حاول مجددا بعد ${/^\d+:\d+$/.test(wait) ? isolate(wait) : wait}.`, lockedOutNoTime: 'محاولات خاطئة كثيرة. حاول مجددا لاحقا.',
    busy: 'ما زلنا نتحقق من محاولة سابقة. انتظر ثانية وحاول مجددا.',
    rateLimited: wait => `طلبات كثيرة. حاول مجددا بعد ${wait}.`, rateLimitedNoTime: 'طلبات كثيرة. انتظر قليلا وحاول مجددا.',
    ownerOnly: 'هذا متاح فقط للمالكين الذين كانوا مرتبطين بالألبوم عند وضع الرمز. لا تستطيع حسابات فريق QD ذلك.',
    ownerOnlySet: 'مالك الألبوم وحده يستطيع وضع رمز. لا تستطيع حسابات فريق QD ذلك.',
    ownerOnlyReset: 'لا تستطيع حسابات فريق QD إعادة تعيين رمز الألبوم. سجل الدخول بحساب مالك الألبوم.',
    noEmail: 'لا يوجد بريد إلكتروني في حسابك، لذلك لا يمكن إعادة تعيين الرمز إذا نسيته. اطلب من دعم QD إضافة بريدك ثم حاول مجددا.',
    conflict: 'تغير شيء في الوقت نفسه. أعد تحميل الصفحة وحاول مجددا.',
    alreadyLocked: 'لهذا الألبوم رمز بالفعل. أعد تحميل الصفحة لرؤيته.',
    notLocked: 'لم يعد لهذا الألبوم رمز. أعد تحميل الصفحة.',
    lockChanged: 'تغير رمز الألبوم للتو. أعد تحميل الصفحة وحاول مجددا.',
    invalidRequest: 'الطلب غير مكتمل. أعد تحميل الصفحة وحاول مجددا.',
    albumLocked: 'أدخل رمز الألبوم للمتابعة.', frozen: 'هذا الألبوم متوقف مؤقتا. تواصل مع دعم QD.',
    invalidCode: 'يجب أن يتكون الرمز من \u20684\u2069 أرقام.', notOwner: 'هذا الحساب ليس من مالكي هذا الألبوم.',
    network: 'تعذر الاتصال بالخدمة. تحقق من الإنترنت وحاول مجددا.', generic: 'حدث خطأ. حاول مجددا.',
    resetDisabled: 'إعادة تعيين الرمز عبر البريد غير متاحة الآن. تواصل مع دعم QD وسنساعدك.',
    resetRateLimited: wait => `طُلب رابط إعادة التعيين عدة مرات خلال الساعة الماضية. تحقق من بريدك، أو اطلب رابطا جديدا بعد ${wait}.`,
    resetRateLimitedNoTime: 'طُلب رابط إعادة التعيين عدة مرات خلال الساعة الماضية. تحقق من بريدك، أو اطلب رابطا جديدا لاحقا.',
    linkInvalid: 'انتهت صلاحية هذا الرابط أو استخدم من قبل. يعمل الرابط مرة واحدة خلال \u206830\u2069 دقيقة.',
    ownersChanged: 'تغير مالكو هذا الألبوم. راجع القائمة مرة أخرى قبل وضع الرمز.',
    seconds: n => `${isolate(n)} ثانية`, minutes: n => `${isolate(n)} دقيقة`, hours: n => n === 1 ? 'ساعة واحدة' : `${isolate(n)} ساعات`,
    forgot: 'نسيت الرمز؟', forgotTitle: 'إعادة تعيين الرمز عبر البريد',
    forgotBody: 'سنرسل رابط إعادة تعيين إلى بريد الشخص الذي وضع هذا الرمز. يعمل الرابط مرة واحدة خلال \u206830\u2069 دقيقة، ويجب أن تكون مسجلا الدخول كمالك لاستخدامه.',
    send: 'أرسل رابط إعادة التعيين', sending: 'جار الإرسال…', back: 'العودة إلى لوحة الأرقام',
    sent: to => `إذا كان لهذا الألبوم رمز، فنحن نرسل رابط إعادة التعيين إلى ${iso(to)}. وهو صالح لمدة \u206830\u2069 دقيقة.`,
    sentUnknown: 'إذا كان لهذا الألبوم رمز، فنحن نرسل رابط إعادة التعيين إلى بريد الشخص الذي وضعه. وهو صالح لمدة \u206830\u2069 دقيقة.',
    spam: 'إذا لم يصلك الرابط خلال بضع دقائق، فتحقق من مجلد الرسائل غير المرغوب فيها أو اطلبه مجددا.', resetUnavailable: 'نسيت الرمز؟ تواصل مع دعم QD.',
    resetTitle: 'وضع رمز جديد للألبوم', resetChecking: 'جار التحقق من رابط إعادة التعيين…', resetSignIn: 'سجل الدخول للمتابعة…',
    whoTitle: 'سيفتح هؤلاء المالكون الألبوم بالرمز الجديد',
    you: email => email ? `أنت (${iso(email)})` : 'أنت', setter: email => email ? `المالك الذي وضع الرمز (${iso(email)})` : 'المالك الذي وضع الرمز',
    othersHad: n => n === 1 ? 'مالك آخر كان لديه الرمز' : `${isolate(n)} من المالكين الآخرين كان لديهم الرمز`,
    othersNew: n => n === 1 ? 'مالك واحد لم يكن لديه الرمز من قبل' : `${isolate(n)} من المالكين لم يكن لديهم الرمز من قبل`,
    youNew: 'لم يكن لديك الرمز من قبل.',
    newWarn: n => n === 1 ? 'مالك واحد لم يكن لديه الرمز من قبل. سيفتح الألبوم بالرمز الجديد أيضا.' : `${isolate(n)} من المالكين لم يكن لديهم الرمز من قبل. سيفتحون الألبوم بالرمز الجديد أيضا.`,
    expires: time => `يعمل هذا الرابط حتى ${isolate(time)}.`,
    resetStepNew: 'اختر رمزا جديدا من \u20684\u2069 أرقام', resetStepConfirm: 'أدخل الرمز الجديد مرة أخرى',
    success: 'تم وضع الرمز الجديد. جار فتح ألبومك…', open: 'افتح ألبومي', startOver: 'ابدأ من جديد',
    invalidTitle: 'هذا الرابط لم يعد يعمل', invalidBody: 'يعمل رابط إعادة التعيين مرة واحدة خلال \u206830\u2069 دقيقة. ويتوقف الرابط القديم أيضا عند طلب رابط أحدث أو تغيير الرمز.',
    requestNew: 'أرسل رابطا جديدا', missingTitle: 'لم نجد رابط إعادة التعيين',
    missingBody: 'افتح الرابط من البريد مرة أخرى. إذا لم يعمل، اطلب رابطا جديدا من شاشة رمز الألبوم.',
    retry: 'حاول مجددا', reload: 'إعادة التحميل',
    byEmail: date => `تمت إعادة تعيين رمز ألبومك عبر البريد في ${isolate(date)}.`,
    bySupport: date => `أعاد دعم QD تعيين رمز ألبومك في ${isolate(date)}.`,
    supportPrompt: 'ضع رمزا جديدا.',
    storageBlocked: 'اسمح لهذا الموقع باستخدام مساحة تخزين المتصفح، ثم افتح رابط إعادة التعيين من بريدك مجددا.',
    emailExtra: 'إذا لم تكن أنت أو مالكا آخر، ضع رمزا جديدا وأمن حساب بريدك.',
    dismiss: 'حسنا', dismissFailed: 'تعذر إخفاء هذا التنبيه. حاول مجددا.',
  },
};
export const words = lang => COPY[lang === 'ar' ? 'ar' : 'en'];
export const offerKey = (uid, bucketId) => `photo-bucket:code-offer:v1:${uid}:${bucketId}`;
export function shouldOfferCode({ uid, bucket, storage }) {
  if (typeof uid !== 'string' || !uid || !bucket || bucket.canUnlock !== true || bucket.locked) return false;
  try { return storage.getItem(offerKey(uid, bucket.id)) === null; } catch { return false; }
}
export function markOfferSeen({ uid, bucketId, storage }) {
  try { storage.setItem(offerKey(uid, bucketId), '1'); return true; } catch { /* not remembered */ return false; }
}

// "15 minutes", "45 seconds", "2 hours": rounded up, so a wait is never shorter than said.
export function waitText(seconds, lang) {
  const c = words(lang), s = Math.max(1, Math.ceil(Number(seconds) || 0));
  if (s < 60) return c.seconds(s);
  if (s < 3600) return c.minutes(Math.ceil(s / 60));
  return c.hours(Math.ceil(s / 3600));
}
// One specific sentence per error code. `action` picks the wording where it matters ("set": OWNER_ONLY means an admin).
export function lockErrorText(error, lang, { action } = {}) {
  const c = words(lang), code = error?.code, wait = Number(error?.retryAfter) > 0 ? waitText(error.retryAfter, lang) : '';
  switch (code) {
    case 'WRONG_CODE': return Number.isInteger(error.triesLeft) ? c.wrong(error.triesLeft) : c.wrongNoCount;
    case 'ALBUM_LOCKED_OUT': return wait ? c.lockedOut(wait) : c.lockedOutNoTime;
    case 'BUSY': return c.busy;
    case 'RATE_LIMITED': return wait ? c.rateLimited(wait) : c.rateLimitedNoTime;
    case 'OWNER_ONLY': return action === 'set' ? c.ownerOnlySet : action === 'reset' ? c.ownerOnlyReset : c.ownerOnly;
    case 'NO_EMAIL': return c.noEmail;
    case 'CONFLICT': return c.conflict;
    case 'ALREADY_LOCKED': return c.alreadyLocked;
    case 'NOT_LOCKED': return c.notLocked;
    case 'LOCK_CHANGED': return c.lockChanged;
    case 'INVALID_REQUEST': return c.invalidRequest;
    case 'ALBUM_LOCKED': return c.albumLocked;
    case 'BUCKET_FROZEN': return c.frozen;
    case 'INVALID_CODE': return c.invalidCode;
    case 'NOT_AN_OWNER': return c.notOwner;
    case 'RESET_DISABLED': return c.resetDisabled;
    case 'RESET_RATE_LIMITED': return wait ? c.resetRateLimited(wait) : c.resetRateLimitedNoTime;
    case 'RESET_LINK_INVALID': return c.linkInvalid;
    case 'OWNERS_CHANGED': return c.ownersChanged;
    default:
      if (error?.status === 429) return wait ? c.rateLimited(wait) : c.rateLimitedNoTime;
      return error?.network ? c.network : c.generic;
  }
}
// The 202 answer is the same whether or not the album has a code, so the wording never claims more than "if".
export const sentText = (sentTo, lang) => `${sentTo ? words(lang).sent(sentTo) : words(lang).sentUnknown} ${words(lang).spam}`;

export function dateText(ms, lang) {
  try { return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-u-nu-latn' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' }).format(ms); }
  catch { return new Date(ms).toDateString(); /* very old browsers: still a readable date */ }
}
export function timeText(ms, lang) {
  try { return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-u-nu-latn' : 'en-GB', { hour: 'numeric', minute: '2-digit' }).format(ms); }
  catch { return new Date(ms).toTimeString().slice(0, 5); /* very old browsers */ }
}
export function noticeText(notice, lang, locked) {
  const c = words(lang), date = dateText(notice.at, lang);
  if (notice.by === 'support') return locked === false ? `${c.bySupport(date)} ${c.supportPrompt}` : c.bySupport(date);
  return `${c.byEmail(date)} ${c.emailExtra}`;
}
// Who will hold the new code. The backend only knows the caller's and the setter's (masked) addresses; everyone else is a count.
export function previewView(owners, lang) {
  const c = words(lang), list = Array.isArray(owners) ? owners : [], rows = [];
  const you = list.find(o => o.you), setter = list.find(o => o.setCode && !o.you), rest = list.filter(o => !o.you && o !== setter);
  if (you) rows.push({ label: c.you(you.email), note: you.hadCode ? '' : c.youNew, isNew: !you.hadCode });
  if (setter) rows.push({ label: c.setter(setter.email), note: '', isNew: !setter.hadCode });
  const had = rest.filter(o => o.hadCode).length, fresh = rest.filter(o => !o.hadCode).length;
  if (had) rows.push({ label: c.othersHad(had), note: '', isNew: false });
  if (fresh) rows.push({ label: c.othersNew(fresh), note: '', isNew: true });
  const newcomers = list.filter(o => !o.you && !o.hadCode).length;
  return { rows, warning: newcomers ? c.newWarn(newcomers) : '' };
}

// The emailed link is `...photo-bucket-reset.html?bucket=<id>#token=<43 chars>`. The token is read from the fragment only.
export const RESET_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export function readResetFragment(hash) {
  if (typeof hash !== 'string' || !hash.startsWith('#')) return null;
  const token = new URLSearchParams(hash.slice(1)).get('token');
  return token && RESET_TOKEN.test(token) ? token : null;
}
// Kept only while the owner signs in (same tab, sessionStorage), bound to the bucket, and never longer than the link lives.
const RESET_KEY = 'photo-bucket:reset', RESET_KEEP_MS = 30 * 60_000;
export function saveResetToken(storage, bucketId, token, now = Date.now()) {
  if (!RESET_TOKEN.test(token || '')) return false;
  try { storage.setItem(RESET_KEY, JSON.stringify({ b: bucketId, t: token, at: now })); return true; } catch { return false; /* storage blocked: the page still works without signing out */ }
}
export function loadResetToken(storage, bucketId, now = Date.now()) {
  try {
    const saved = JSON.parse(storage.getItem(RESET_KEY));
    if (saved?.b === bucketId && RESET_TOKEN.test(saved.t || '') && now - saved.at < RESET_KEEP_MS && now >= saved.at) return saved.t;
    if (saved && now - saved.at >= RESET_KEEP_MS) storage.removeItem(RESET_KEY);
  } catch { /* unreadable or blocked: treated as no link */ }
  return null;
}
export function clearResetToken(storage) { try { storage.removeItem(RESET_KEY); } catch { /* nothing stored */ } }

export function takeResetToken(storage, bucketId) {
  const token = loadResetToken(storage, bucketId);
  if (token) clearResetToken(storage);
  return token;
}

// L7: the keypad never waits on a slow check. Resolves with the value, or the fallback after `ms` or on failure.
export function settleWithin(value, ms, fallback) {
  return Promise.race([Promise.resolve(value).catch(() => fallback), new Promise(resolve => setTimeout(resolve, ms, fallback))]);
}

// For the copy lint test: every sentence in both languages, with sample values filled in.
export function allCopyForLint() {
  const out = [];
  for (const c of Object.values(COPY)) for (const value of Object.values(c)) {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) out.push(...value);
    else if (typeof value === 'function') for (const sample of [0, 1, 2, 'c***@gmail.com', '12 minutes']) out.push(String(value(sample)));
  }
  return out;
}
