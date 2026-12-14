// Self-service password reset for the shared dashboard sign in (admins and customers).
// Pure logic: Firebase is passed in, so the page never reveals which emails have accounts
// and tests never touch a live project.
export const COOLDOWN_MS = 60000;

export const RESET_COPY = {
  en: {
    link: 'Forgot password?',
    title: 'Reset your password',
    description: 'Enter your email and we will send you a link to choose a new password.',
    emailLabel: 'Email',
    send: 'Send reset link',
    sending: 'Sending...',
    wait: 'Send again in {s}s',
    back: 'Back to sign in',
    stuck: 'Still stuck? Message us',
    neutral: 'If an account exists for this email, we sent a reset link. Check your inbox and spam folder.',
    invalidEmail: 'Enter a valid email address.',
    cooldown: 'Please wait {s} seconds before sending another link.',
    tooMany: 'Too many requests. Please wait a few minutes and try again.',
    network: 'We could not reach the server. Check your connection and try again.',
    generic: 'We could not send the link right now. Please try again in a moment.',
  },
  ar: {
    link: 'نسيت كلمة المرور؟',
    title: 'إعادة تعيين كلمة المرور',
    description: 'أدخل بريدك الإلكتروني وسنرسل لك رابطاً لاختيار كلمة مرور جديدة.',
    emailLabel: 'البريد الإلكتروني',
    send: 'إرسال رابط إعادة التعيين',
    sending: 'جاري الإرسال...',
    wait: 'أعد الإرسال بعد {s} ث',
    back: 'العودة إلى تسجيل الدخول',
    stuck: 'ما زلت تواجه مشكلة؟ راسلنا',
    neutral: 'إذا كان هناك حساب لهذا البريد الإلكتروني، فقد أرسلنا رابط إعادة التعيين. تحقق من صندوق الوارد ومن الرسائل غير المرغوب فيها.',
    invalidEmail: 'أدخل بريداً إلكترونياً صحيحاً.',
    cooldown: 'يرجى الانتظار {s} ثانية قبل إرسال رابط آخر.',
    tooMany: 'محاولات كثيرة. يرجى الانتظار بضع دقائق ثم المحاولة مرة أخرى.',
    network: 'تعذر الاتصال بالخادم. تحقق من اتصالك وحاول مرة أخرى.',
    generic: 'تعذر إرسال الرابط الآن. يرجى المحاولة بعد قليل.',
  },
};

export function pickResetLanguage({ query, stored, browser } = {}) {
  for (const value of [query, stored]) if (value === 'ar' || value === 'en') return value;
  return String(browser || '').toLowerCase().startsWith('ar') ? 'ar' : 'en';
}

export function isValidResetEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

export function cooldownRemainingMs(lastSentAt, now) {
  if (!lastSentAt) return 0;
  return Math.max(0, COOLDOWN_MS - (now - lastSentAt));
}

// The user returns to their own sign in page on the same origin after choosing a new
// password. Only these fixed clean paths are ever used; no caller input reaches the URL.
const RETURN_PATHS = { admin: '/dashboard-login', customer: '/customer-login' };

export function buildActionCodeSettings(origin, surface) {
  const path = surface === 'customer' ? RETURN_PATHS.customer : RETURN_PATHS.admin;
  return { url: `${origin}${path}`, handleCodeInApp: false };
}

export async function requestPasswordReset({ sendPasswordResetEmail, auth, email, origin, surface, lang = 'en', now = Date.now(), lastSentAt = 0 }) {
  const copy = RESET_COPY[lang] || RESET_COPY.en;
  const address = String(email || '').trim();
  if (!isValidResetEmail(address)) return { status: 'invalid-email', message: copy.invalidEmail, cooldownMs: 0 };
  const remaining = cooldownRemainingMs(lastSentAt, now);
  if (remaining > 0) {
    return { status: 'cooldown', message: copy.cooldown.replace('{s}', String(Math.ceil(remaining / 1000))), cooldownMs: remaining };
  }
  try {
    await sendPasswordResetEmail(auth, address, buildActionCodeSettings(origin, surface));
  } catch (error) {
    const code = error?.code;
    if (code === 'auth/too-many-requests') return { status: 'rate-limited', message: copy.tooMany, cooldownMs: COOLDOWN_MS };
    if (code === 'auth/network-request-failed') return { status: 'error', message: copy.network, cooldownMs: 0 };
    // Unknown account or a server side format rejection looks exactly like success.
    if (code === 'auth/user-not-found' || code === 'auth/invalid-email') return { status: 'sent', message: copy.neutral, cooldownMs: COOLDOWN_MS };
    return { status: 'error', message: copy.generic, cooldownMs: 0 };
  }
  return { status: 'sent', message: copy.neutral, cooldownMs: COOLDOWN_MS };
}
