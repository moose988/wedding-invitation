export const PASSWORD_SETUP_URL = "./dashboard-login.html?setup=password";

export async function needsNewPassword(user) {
  if (!user) return false;
  const { claims } = await user.getIdTokenResult(true);
  return claims.mustChangePassword === true;
}

export function sendToPasswordSetup(win = window) {
  win.location.replace(PASSWORD_SETUP_URL);
}

export const SESSION_REQUIRED_URL = "./dashboard-login.html?message=session-required";
export async function gateNewPassword(user, win = window) {
  // true means: stop loading this page, we are navigating away
  try {
    if (!(await needsNewPassword(user))) return false;
    sendToPasswordSetup(win);
  } catch {
    win.location.replace(SESSION_REQUIRED_URL);
  }
  return true;
}

export function validateNewPassword({ password = "", confirm = "" } = {}) {
  let error = null;
  if (!password) error = "newRequired";
  else if (password.trim().length < 8) error = "tooShort";
  else if (password.length > 128) error = "tooLong";
  if (error) return { password: error, confirm: null };
  return { password: null, confirm: !confirm ? "confirmRequired" : confirm !== password ? "mismatch" : null };
}

export async function saveNewPassword(user, password, fetchImpl = fetch) {
  const token = await user.getIdToken();
  let response;
  try {
    response = await fetchImpl("/api/account-password", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ password }),
    });
  } catch {
    throw Object.assign(new Error("password-save-failed"), { code: "NETWORK" });
  }
  if (response.ok) return;
  let body;
  try { body = await response.json(); } catch {}
  throw Object.assign(new Error("password-save-failed"), { code: body?.code || "INTERNAL", status: response.status });
}

export function errorKeyForCode(code) {
  switch (code) {
    case "REAUTH_REQUIRED":
    case "UNAUTHENTICATED": return "reauth";
    case "NETWORK": return "network";
    case "WEAK_PASSWORD": return "tooShort";
    case "NOT_REQUIRED": return null;
    default: return "failed";
  }
}

export function applyPasswordSetupCopy(doc, lang) {
  const copy = FIRST_PASSWORD_COPY[lang];
  for (const node of doc.querySelectorAll("[data-i18n-setup]")) {
    node.textContent = copy[node.dataset.i18nSetup];
  }
  for (const node of doc.querySelectorAll("[data-i18n-setup-aria]")) {
    node.setAttribute("aria-label", copy[node.dataset.i18nSetupAria]);
  }
}

export const FIRST_PASSWORD_COPY = {
  en: {
    title: "Choose your own password",
    body: "You signed in with a password we set up for you. Pick a new one that only you know before you continue.",
    newLabel: "New password",
    confirmLabel: "Confirm new password",
    hint: "At least 8 characters.",
    newRequired: "Enter a new password.",
    confirmRequired: "Enter the new password again.",
    tooShort: "Use at least 8 characters.",
    tooLong: "Use 128 characters or fewer.",
    mismatch: "The two passwords do not match.",
    reauth: "For your safety, sign in again, then choose your new password.",
    network: "We could not reach the server. Check your connection and try again.",
    failed: "Your new password could not be saved. Please try again.",
    save: "Save and continue",
    saving: "Saving...",
    saved: "Password saved. Opening your account...",
    signOut: "Sign out",
    show: "Show password",
    hide: "Hide password",
  },
  ar: {
    title: "اختر كلمة مرور خاصة بك",
    body: "دخلت بكلمة مرور أعددناها لك. اختر كلمة مرور جديدة لا يعرفها أحد غيرك قبل المتابعة.",
    newLabel: "كلمة المرور الجديدة",
    confirmLabel: "تأكيد كلمة المرور الجديدة",
    hint: "8 أحرف على الأقل.",
    newRequired: "أدخل كلمة مرور جديدة.",
    confirmRequired: "أدخل كلمة المرور الجديدة مرة أخرى.",
    tooShort: "استخدم 8 أحرف على الأقل.",
    tooLong: "استخدم 128 حرفا أو أقل.",
    mismatch: "كلمتا المرور غير متطابقتين.",
    reauth: "لحمايتك، سجل الدخول مرة أخرى ثم اختر كلمة المرور الجديدة.",
    network: "تعذر الوصول إلى الخادم. تحقق من اتصالك وحاول مرة أخرى.",
    failed: "تعذر حفظ كلمة المرور الجديدة. حاول مرة أخرى.",
    save: "حفظ ومتابعة",
    saving: "جار الحفظ...",
    saved: "تم حفظ كلمة المرور. جار فتح حسابك...",
    signOut: "تسجيل الخروج",
    show: "إظهار كلمة المرور",
    hide: "إخفاء كلمة المرور",
  },
};
