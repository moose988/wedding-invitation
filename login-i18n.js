// English and Arabic copy for both sign in pages, plus the pure checks the form uses.
// No Firebase here: it loads first, so the page shows the right language before the SDK arrives.
import { RESET_COPY, pickResetLanguage } from "./password-reset.js?v=20261214-forgot-password-2";

export const LANG_KEY = "qd-templates-lang";

export const LOGIN_COPY = {
  en: {
    common: {
      staffTitle: "Check your email",
      staffBody: "We sent a 6 digit code to {to}. It works for 5 minutes.",
      staffBackupTitle: "Enter your backup code",
      staffBackupLabel: "Backup code",
      staffBackupToggle: "Use a backup code",
      staffEmailToggle: "Use the email code instead",
      staffBackupWrong: "That backup code is not right, or it was already used.",
      staffLabel: "Sign in code",
      staffConfirm: "Confirm",
      staffResend: "Send a new code",
      staffCountdown: "Send a new code in {time}",
      staffSwitch: "Use a different account",
      staffWrong: "That code is not right. {n} tries left.",
      staffExpired: "That code has expired. Send a new one.",
      staffLimited: "Too many tries. Try again in {minutes} minutes.",
      staffLocked: "Sign in is locked for 30 minutes. Contact QD Systems if this was not you.",
      staffMail: "We could not send the email. Try again in a minute.",
      staffUnavailable: "Staff sign in is not available right now. Contact QD Systems.",
      staffNetwork: "Check your connection and try again.",
      staffReauth: "Sign in again to continue.",
      brandHome: "QD Events home",
      langToggle: "عرض الصفحة بالعربية",
      emailLabel: "Email",
      emailPlaceholder: "name@example.com",
      passwordLabel: "Password",
      showPassword: "Show password",
      hidePassword: "Hide password",
      capsLock: "Caps Lock is on",
      submit: "Sign in",
      signingIn: "Signing in...",
      emailRequired: "Enter your email address.",
      emailInvalid: "Enter a valid email address.",
      passwordRequired: "Enter your password.",
      credentials: "That email and password do not match. Try again or reset your password.",
      tooMany: "Too many attempts. Please wait a few minutes and try again.",
      network: "We could not reach the server. Check your connection and try again.",
      unexpected: "Something went wrong. Please try again.",
      notConfigured: "Sign in is not set up yet, so dashboard access is unavailable.",
      notReady: "Sign in is still getting ready. Please try again in a moment.",
      prepareFailed: "Sign in could not be prepared. Please refresh and try again.",
      initFailed: "Sign in could not start. Please refresh and try again.",
      signedOut: "You signed out successfully.",
      passwordReauth: "For your safety, sign in again, then choose your new password.",
      sessionRequired: "Please sign in to continue to the dashboard.",
      staffSessionEnded: "Your staff session ended. Sign in again with your password and email code.",
      accessDenied: "This account does not have dashboard access for that event.",
      missingWedding: "Please sign in from the dashboard link for your event.",
      openingAdmin: "Opening All Events...",
      openingCustomer: "Opening My Events...",
    },
    admin: {
      docTitle: "Administrator sign in · QD Events",
      storyEyebrow: "QD Events workspace",
      storyTitleA: "Your events.",
      storyTitleB: "One clear view.",
      storyIntro: "Guests, seating, invitations and photo albums for every event you run, in one calm place.",
      storyFoot: "Private workspace for the QD team",
      cardEyebrow: "Administrator access",
      title: "Welcome back.",
      description: "Sign in to manage your events and customer accounts.",
      footer: "Your event workspace, all in one place.",
      switchPrompt: "Planning your own celebration?",
      switchLink: "Customer sign in",
    },
    customer: {
      docTitle: "Customer sign in · QD Events",
      storyTitleA: "Your celebration,",
      storyTitleB: "your people.",
      occasionsLabel: "Events you can plan",
      occasionWeddings: "Weddings",
      occasionEngagement: "Engagement",
      occasionReveal: "Gender Reveal",
      occasionBirthdays: "Birthdays",
      occasionCelebrations: "Celebrations",
      artKicker: "A moment to remember",
      artTitleA: "Made for",
      artTitleB: "your story",
      artDetail: "INVITATIONS · PLANNING · JOY",
      artCaption: "Every detail, in its place",
      cardEyebrow: "Customer access",
      title: "Your celebration awaits",
      description: "Sign in to manage your events, guests and seating.",
      footer: "Invitations, guests and seating, all in one place.",
      switchPrompt: "Part of the QD team?",
      switchLink: "Administrator sign in",
    },
  },
  ar: {
    common: {
      staffTitle: "تحقق من بريدك الإلكتروني",
      staffBody: "أرسلنا رمزًا من 6 أرقام إلى {to}. الرمز صالح لمدة 5 دقائق.",
      staffBackupTitle: "أدخل الرمز الاحتياطي",
      staffBackupLabel: "الرمز الاحتياطي",
      staffBackupToggle: "استخدام رمز احتياطي",
      staffEmailToggle: "استخدام رمز البريد الإلكتروني بدلًا من ذلك",
      staffBackupWrong: "الرمز الاحتياطي غير صحيح أو سبق استخدامه.",
      staffLabel: "رمز تسجيل الدخول",
      staffConfirm: "تأكيد",
      staffResend: "إرسال رمز جديد",
      staffCountdown: "يمكنك إرسال رمز جديد بعد {time}",
      staffSwitch: "استخدام حساب آخر",
      staffWrong: "الرمز غير صحيح. عدد المحاولات المتبقية هو {n}.",
      staffExpired: "انتهت صلاحية الرمز. أرسل رمزًا جديدًا.",
      staffLimited: "تجاوزت عدد المحاولات المسموح به. حاول مرة أخرى بعد {minutes} دقيقة.",
      staffLocked: "تم تعليق تسجيل الدخول لمدة 30 دقيقة. تواصل مع QD Systems إذا لم تكن أنت من حاول تسجيل الدخول.",
      staffMail: "تعذر إرسال الرسالة. حاول مرة أخرى بعد دقيقة.",
      staffUnavailable: "تسجيل دخول الموظفين غير متاح حاليًا. تواصل مع QD Systems.",
      staffNetwork: "تحقق من اتصالك بالإنترنت وحاول مرة أخرى.",
      staffReauth: "سجّل الدخول مرة أخرى للمتابعة.",
      brandHome: "الصفحة الرئيسية لـ QD Events",
      langToggle: "View this page in English",
      emailLabel: "البريد الإلكتروني",
      emailPlaceholder: "name@example.com",
      passwordLabel: "كلمة المرور",
      showPassword: "إظهار كلمة المرور",
      hidePassword: "إخفاء كلمة المرور",
      capsLock: "مفتاح الأحرف الكبيرة مفعّل",
      submit: "تسجيل الدخول",
      signingIn: "جاري تسجيل الدخول...",
      emailRequired: "أدخل بريدك الإلكتروني.",
      emailInvalid: "أدخل بريداً إلكترونياً صحيحاً.",
      passwordRequired: "أدخل كلمة المرور.",
      credentials: "البريد الإلكتروني وكلمة المرور غير متطابقين. حاول مرة أخرى أو أعد تعيين كلمة المرور.",
      tooMany: "محاولات كثيرة. يرجى الانتظار بضع دقائق ثم المحاولة مرة أخرى.",
      network: "تعذر الاتصال بالخادم. تحقق من اتصالك وحاول مرة أخرى.",
      unexpected: "حدث خطأ ما. يرجى المحاولة مرة أخرى.",
      notConfigured: "تسجيل الدخول غير مُعدّ بعد، لذلك لوحة التحكم غير متاحة.",
      notReady: "تسجيل الدخول قيد التجهيز. يرجى المحاولة بعد لحظات.",
      prepareFailed: "تعذر تجهيز تسجيل الدخول. يرجى تحديث الصفحة والمحاولة مرة أخرى.",
      initFailed: "تعذر بدء تسجيل الدخول. يرجى تحديث الصفحة والمحاولة مرة أخرى.",
      signedOut: "تم تسجيل خروجك بنجاح.",
      passwordReauth: "لحمايتك، سجل الدخول مرة أخرى ثم اختر كلمة المرور الجديدة.",
      sessionRequired: "يرجى تسجيل الدخول للمتابعة إلى لوحة التحكم.",
      staffSessionEnded: "انتهت جلسة الموظف. سجّل الدخول مرة أخرى بكلمة المرور ورمز البريد الإلكتروني.",
      accessDenied: "هذا الحساب لا يملك صلاحية الوصول إلى لوحة تحكم هذه المناسبة.",
      missingWedding: "يرجى تسجيل الدخول من رابط لوحة التحكم الخاص بمناسبتك.",
      openingAdmin: "جاري فتح كل المناسبات...",
      openingCustomer: "جاري فتح مناسباتي...",
    },
    admin: {
      docTitle: "دخول المسؤول · QD Events",
      storyEyebrow: "مساحة عمل QD Events",
      storyTitleA: "مناسباتك.",
      storyTitleB: "في رؤية واحدة واضحة.",
      storyIntro: "الضيوف والمقاعد والدعوات وألبومات الصور لكل مناسبة تديرها، في مكان واحد هادئ.",
      storyFoot: "مساحة عمل خاصة بفريق QD",
      cardEyebrow: "دخول المسؤول",
      title: "أهلاً بعودتك.",
      description: "سجّل الدخول لإدارة مناسباتك وحسابات العملاء.",
      footer: "مساحة عمل مناسباتك، كلها في مكان واحد.",
      switchPrompt: "تخطط لمناسبتك الخاصة؟",
      switchLink: "دخول العملاء",
    },
    customer: {
      docTitle: "دخول العملاء · QD Events",
      storyTitleA: "احتفالك،",
      storyTitleB: "مع أحبّتك.",
      occasionsLabel: "مناسبات يمكنك التخطيط لها",
      occasionWeddings: "حفلات الزفاف",
      occasionEngagement: "الخطوبة",
      occasionReveal: "كشف جنس المولود",
      occasionBirthdays: "أعياد الميلاد",
      occasionCelebrations: "الاحتفالات",
      artKicker: "لحظة لا تُنسى",
      artTitleA: "صُممت",
      artTitleB: "لقصتك",
      artDetail: "دعوات · تخطيط · فرح",
      artCaption: "كل تفصيل في مكانه",
      cardEyebrow: "دخول العملاء",
      title: "احتفالك بانتظارك",
      description: "سجّل الدخول لإدارة مناسباتك وضيوفك وترتيب المقاعد.",
      footer: "الدعوات والضيوف والمقاعد، كلها في مكان واحد.",
      switchPrompt: "من فريق QD؟",
      switchLink: "دخول المسؤول",
    },
  },
};

export function loginCopy(lang, surface) {
  const set = LOGIN_COPY[lang] || LOGIN_COPY.en;
  return { ...set.common, ...(set[surface] || set.admin) };
}

export function validateLogin({ email, password } = {}) {
  const address = String(email || "").trim();
  return {
    email: !address ? "emailRequired" : /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(address) ? null : "emailInvalid",
    password: String(password || "") ? null : "passwordRequired",
  };
}

// Every credential failure gets the same message, so the form never says which emails have accounts.
// Anything else (a Firestore read after a good sign in, a script error, a new auth code) is not the
// person's typing, so it must not tell them their password is wrong.
const CREDENTIAL_CODES = new Set([
  "auth/invalid-credential",
  "auth/invalid-login-credentials",
  "auth/wrong-password",
  "auth/user-not-found",
  "auth/invalid-email",
  "auth/user-disabled",
]);

export function signInErrorKey(code) {
  if (code === "auth/too-many-requests") return "tooMany";
  if (code === "auth/network-request-failed") return "network";
  return CREDENTIAL_CODES.has(code) ? "credentials" : "unexpected";
}

export function pageSurface(doc) {
  return doc.body?.dataset.accountSurface === "customer" ? "customer" : "admin";
}

export function initialLanguage(win) {
  let stored = "";
  try { stored = win.localStorage.getItem(LANG_KEY) || ""; } catch { /* storage may be blocked */ }
  return pickResetLanguage({ query: new URLSearchParams(win.location.search).get("lang"), stored, browser: win.navigator.language });
}

// Writes every static string. Only textContent and attributes, never HTML.
export function applyStaticCopy(doc, lang) {
  const surface = pageSurface(doc);
  const copy = loginCopy(lang, surface);
  const reset = RESET_COPY[lang] || RESET_COPY.en;
  const root = doc.documentElement;
  root.lang = lang;
  root.dir = lang === "ar" ? "rtl" : "ltr";
  doc.title = copy.docTitle;
  doc.querySelectorAll("[data-i18n]").forEach((node) => { node.textContent = copy[node.dataset.i18n] ?? node.textContent; });
  doc.querySelectorAll("[data-i18n-reset]").forEach((node) => { node.textContent = reset[node.dataset.i18nReset] ?? node.textContent; });
  doc.querySelectorAll("[data-i18n-aria]").forEach((node) => { node.setAttribute("aria-label", copy[node.dataset.i18nAria] ?? ""); });
  doc.querySelectorAll("[data-i18n-placeholder]").forEach((node) => { node.placeholder = copy[node.dataset.i18nPlaceholder] ?? ""; });
  const toggle = doc.getElementById("langToggle");
  if (toggle) {
    toggle.dataset.active = lang;
    // Its label names the other language, so it is read in that language.
    toggle.lang = lang === "ar" ? "en" : "ar";
  }
  // Releases the guard login-lang-early.js sets so Arabic never paints in English first.
  root.removeAttribute("data-i18n-pending");
  return copy;
}

if (typeof document !== "undefined" && typeof window !== "undefined") applyStaticCopy(document, initialLanguage(window));
