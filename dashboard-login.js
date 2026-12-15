import {
  initFirebase,
  isFirebaseConfigured,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
} from "./firebase-config.js";
import {
  initializeFirebaseServicesForRoute,
  waitForFirebaseSessionPersistence,
} from "./firebase-service-scopes.js";

import * as accountApi from "./firebase-config.js";
import { isPlatformAdmin, redeemCustomerGrants } from "./account-access.js";
import { photoBucketReturn, soleBucketTarget } from "./photo-bucket/return-link.js";
import { passwordRecoveryUrl } from "./login-recovery.js?v=2";
import { RESET_COPY, cooldownRemainingMs, requestPasswordReset } from "./password-reset.js?v=20261214-forgot-password-2";
import { LANG_KEY, applyStaticCopy, initialLanguage, loginCopy, signInErrorKey, validateLogin } from "./login-i18n.js?v=20261215-login-redesign-2";

const params = new URLSearchParams(window.location.search);

const elements = {
  loginForm: document.getElementById("loginForm"),
  authStatus: document.getElementById("authStatus"),
  loginEyebrow: document.getElementById("loginEyebrow"),
  loginTitle: document.getElementById("loginTitle"),
  loginDescription: document.getElementById("loginDescription"),
  loginSubmitButton: document.getElementById("loginSubmitButton"),
  loginSubmitLabel: document.getElementById("loginSubmitLabel"),
  emailInput: document.getElementById("loginEmail"),
  passwordInput: document.getElementById("loginPassword"),
  emailError: document.getElementById("loginEmailError"),
  passwordError: document.getElementById("loginPasswordError"),
  capsHint: document.getElementById("capsLockHint"),
  langToggle: document.getElementById("langToggle"),
  passwordToggle: document.querySelector("[data-password-toggle]"),
  eyeShow: document.querySelector("[data-eye-show]"),
  eyeHide: document.querySelector("[data-eye-hide]"),
  spinner: document.querySelector(".planner-login__spinner"),
  submitArrow: document.querySelector(".planner-login__submit-arrow"),
};

let services = null;
let servicesReady = Promise.resolve(false);
let isRedirecting = false;
const RESET_SENT_KEY = "qd:password-reset:last-sent";
let resetTimer = 0;
let resetBusy = false;
let resetLang = "en";
// Messages are kept as copy keys, so switching language re-renders whatever is showing.
const ui = { lang: "en", status: null, errors: { email: null, password: null }, capsOn: false, resetMessage: null };
const PASSWORD_DESCRIBED_BY = "loginPasswordError capsLockHint";

init();

function init() {
  ui.lang = initialLanguage(window);
  resetLang = ui.lang;
  applyStaticCopy(document, ui.lang);
  elements.langToggle?.addEventListener("click", toggleLanguage);
  elements.passwordToggle?.addEventListener("click", togglePasswordVisibility);
  initFieldChecks();
  initPasswordReset();
  elements.loginForm?.addEventListener("submit", handleLogin);
  renderDynamicCopy();

  if (!isFirebaseConfigured()) {
    setStatus("notConfigured", "error");
    return;
  }

  try {
    services = initializeFirebaseServicesForRoute(
      {},
      { dashboard: initFirebase },
    );
    servicesReady = waitForFirebaseSessionPersistence(services)
      .then(() => true)
      .catch((error) => {
        console.error("Firebase session could not be prepared.", error);
        setStatus("prepareFailed", "error");
        return false;
      });
  } catch (error) {
    console.error("Firebase session could not be initialized.", error);
    setStatus("initFailed", "error");
    return;
  }
  const statusMessage = {
    "signed-out": ["signedOut", "ok"],
    "session-required": ["sessionRequired", "info"],
    "access-denied": ["accessDenied", "error"],
    "missing-wedding": ["missingWedding", "info"],
    "firebase-not-configured": ["notConfigured", "error"],
  }[params.get("message")];
  if (statusMessage) setStatus(...statusMessage);
}

async function handleLogin(event) {
  event.preventDefault();
  if (elements.loginSubmitButton.disabled) return;
  const errors = validateLogin({ email: elements.emailInput.value, password: elements.passwordInput.value });
  setFieldError("email", errors.email);
  setFieldError("password", errors.password);
  if (errors.email || errors.password) {
    setStatus(null);
    const { emailInput, passwordInput } = elements;
    (errors.email ? emailInput : passwordInput).focus();
    return;
  }
  if (!services?.auth) {
    setStatus("notReady", "error");
    return;
  }

  // Submit as a real password field, so the browser offers to save it even if it was shown.
  setPasswordVisible(false);
  const email = event.currentTarget.email.value.trim();
  const password = event.currentTarget.password.value;
  setStatus("signingIn", "info");
  setSubmitLoading(true);

  try {
    if (!(await servicesReady)) return;
    const { user } = await signInWithEmailAndPassword(services.auth, email, password);
    try { await redeemCustomerGrants(accountApi, services.db, user); }
    catch (error) { console.warn("Customer linking will be retried from the event list.", error.code || "unavailable"); }
    services.isAdmin = await isPlatformAdmin(accountApi, services.db, user.uid);
    setStatus(services.isAdmin ? "openingAdmin" : "openingCustomer", "ok");
    redirectAfterLogin();
  } catch (error) {
    // One message for every credential failure, so the page never reveals which emails have accounts.
    // Anything unexpected (a Firestore read after a good sign in, a script error) keeps its full stack.
    const key = signInErrorKey(error?.code);
    if (key === "unexpected") console.error(error);
    else console.warn("Sign in did not complete.", error?.code);
    setStatus(key, "error");
  } finally {
    if (!isRedirecting) {
      setSubmitLoading(false);
      // The button was disabled while busy, which drops focus; give it back to the password field.
      if (ui.status?.tone === "error") elements.passwordInput.focus();
    }
  }
}

function setStatus(key, tone = "info") {
  ui.status = key ? { key, tone } : null;
  renderStatus();
}

function renderStatus() {
  const copy = loginCopy(ui.lang, surface());
  elements.authStatus.textContent = ui.status ? copy[ui.status.key] || "" : "";
  if (ui.status) elements.authStatus.dataset.tone = ui.status.tone;
  else delete elements.authStatus.dataset.tone;
  // Focus moves to the password field after an error, so the field itself points at the message.
  const tone = ui.status?.tone;
  elements.passwordInput.setAttribute("aria-describedby", tone === "error" ? `${PASSWORD_DESCRIBED_BY} authStatus` : PASSWORD_DESCRIBED_BY);
}

function setFieldError(field, key) {
  ui.errors[field] = key || null;
  const input = field === "email" ? elements.emailInput : elements.passwordInput;
  const slot = field === "email" ? elements.emailError : elements.passwordError;
  if (key) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
  slot.textContent = key ? loginCopy(ui.lang, surface())[key] : "";
}

function initFieldChecks() {
  const { emailInput, passwordInput } = elements;
  emailInput.addEventListener("input", () => { if (ui.errors.email) setFieldError("email", null); });
  passwordInput.addEventListener("input", () => { if (ui.errors.password) setFieldError("password", null); });
  // Only a finished, malformed address is flagged on blur; an empty field is left alone until submit.
  emailInput.addEventListener("blur", () => {
    if (!emailInput.value.trim()) return;
    setFieldError("email", validateLogin({ email: emailInput.value, password: "x" }).email);
  });
  const readCaps = (event) => {
    if (typeof event.getModifierState !== "function") return;
    const on = event.getModifierState("CapsLock");
    if (on !== ui.capsOn) { ui.capsOn = on; renderCaps(); }
  };
  passwordInput.addEventListener("keydown", readCaps);
  passwordInput.addEventListener("keyup", readCaps);
  passwordInput.addEventListener("blur", () => { ui.capsOn = false; renderCaps(); });
}

function renderCaps() {
  elements.capsHint.textContent = ui.capsOn ? loginCopy(ui.lang, surface()).capsLock : "";
}

function surface() {
  return document.body.dataset.accountSurface === "customer" ? "customer" : "admin";
}

function toggleLanguage() {
  ui.lang = ui.lang === "ar" ? "en" : "ar";
  resetLang = ui.lang;
  try { localStorage.setItem(LANG_KEY, ui.lang); } catch { /* the choice still applies to this page view */ }
  if (params.has("lang")) {
    // Keep a shared ?lang= link from overriding the choice on reload.
    const url = new URL(window.location.href);
    url.searchParams.set("lang", ui.lang);
    window.history.replaceState(window.history.state, "", url);
  }
  applyStaticCopy(document, ui.lang);
  renderDynamicCopy();
}

function renderDynamicCopy() {
  const copy = loginCopy(ui.lang, surface());
  const visible = elements.passwordInput.type === "text";
  elements.passwordToggle?.setAttribute("aria-label", visible ? copy.hidePassword : copy.showPassword);
  setFieldError("email", ui.errors.email);
  setFieldError("password", ui.errors.password);
  renderStatus();
  renderCaps();
  const resetStatus = document.getElementById("resetStatus");
  if (resetStatus && ui.resetMessage) resetStatus.textContent = resetMessageText(ui.resetMessage);
  if (document.getElementById("resetPanel") && !document.getElementById("resetPanel").hidden) renderResetButton();
}

function togglePasswordVisibility() {
  setPasswordVisible(elements.passwordInput.type !== "text");
}

function setPasswordVisible(visible) {
  elements.passwordInput.type = visible ? "text" : "password";
  if (!elements.passwordToggle) return;
  elements.passwordToggle.setAttribute("aria-pressed", String(visible));
  const copy = loginCopy(ui.lang, surface());
  elements.passwordToggle.setAttribute("aria-label", visible ? copy.hidePassword : copy.showPassword);
  elements.eyeShow.hidden = visible;
  elements.eyeHide.hidden = !visible;
}

function setSubmitLoading(isLoading) {
  // Only the icon slot changes: the spinner takes the arrow's place, so nothing moves.
  // The status line below the button says "Signing in..." for screen readers and sighted users.
  elements.loginSubmitButton.disabled = isLoading;
  elements.loginSubmitButton.setAttribute("aria-busy", String(isLoading));
  elements.spinner.hidden = !isLoading;
  elements.submitArrow.hidden = isLoading;
}

async function redirectAfterLogin() {
  isRedirecting = true;
  // Photo Bucket links: after sign-in go straight back to that page instead of the dashboard.
  const photoBucketPage = photoBucketReturn(params.get("next"), window.location.href);
  if (photoBucketPage) {
    window.location.replace(photoBucketPage);
    return;
  }
  const weddingId = params.get("wedding")?.trim() || "";
  const requestedSide = params.get("side")?.trim().toLowerCase() || "";
  if (weddingId && params.get("workspace") === "side") {
    const target = new URL("./side.html", window.location.href);
    target.searchParams.set("wedding", weddingId);
    if (["bride", "groom", "family", "all"].includes(requestedSide)) {
      target.searchParams.set("side", requestedSide);
    }
    window.location.replace(target.toString());
    return;
  }
  if (!services.isAdmin) {
    // Only bucket-only accounts bypass the combined event list.
    try {
      const user = services.auth.currentUser;
      const { createOwnerAdapter } = await import("./photo-bucket/adapters.js");
      const events = accountApi.query(accountApi.collection(services.db, "users", user.uid, "weddingAccess"), accountApi.limit(1));
      const buckets = (await createOwnerAdapter(user)).list();
      const lookup = Promise.all([accountApi.getDocs(events), buckets]);
      const [eventAccess, linkedBuckets] = await Promise.race([lookup, new Promise((resolve) => setTimeout(resolve, 5000, []))]);
      const target = eventAccess?.empty ? soleBucketTarget(linkedBuckets) : "";
      if (target) {
        window.location.replace(target);
        return;
      }
    } catch (error) {
      console.warn("Photo Bucket lookup skipped.", error);
    }
  }
  window.location.replace(services.isAdmin ? "./all-events.html" : "./customer-events.html");
}

function readLastSent() {
  try { return Number(localStorage.getItem(RESET_SENT_KEY)) || 0; } catch { return 0; }
}

function initPasswordReset() {
  const link = document.getElementById("forgotPasswordLink");
  const panel = document.getElementById("resetPanel");
  const form = document.getElementById("resetForm");
  if (!link || !panel || !form) return;
  // Reset copy comes from data-i18n-reset in login-i18n.js and follows the page language.
  const support = document.getElementById("resetSupportLink");
  const emailInput = document.getElementById("loginEmail");
  const resetEmail = document.getElementById("resetEmail");
  const updateSupport = () => { support.href = passwordRecoveryUrl(resetEmail.value); };
  resetEmail.addEventListener("input", () => { updateSupport(); clearResetStatus(); resetEmail.removeAttribute("aria-invalid"); });

  const setOpen = (open) => {
    panel.hidden = !open;
    elements.loginForm.hidden = open;
    elements.authStatus.hidden = open;
    link.setAttribute("aria-expanded", String(open));
    if (open) {
      resetEmail.value = emailInput.value.trim();
      clearResetStatus();
      updateSupport();
      renderResetButton();
      resetEmail.focus();
    } else {
      emailInput.value = resetEmail.value.trim() || emailInput.value;
      link.focus();
    }
  };
  link.addEventListener("click", () => setOpen(true));
  document.getElementById("resetBackButton").addEventListener("click", () => setOpen(false));
  form.addEventListener("submit", handleResetSubmit);
}

function renderResetButton() {
  const button = document.getElementById("resetSendButton");
  const label = document.getElementById("resetSendLabel");
  const copy = RESET_COPY[resetLang];
  window.clearTimeout(resetTimer);
  if (resetBusy) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    label.textContent = copy.sending;
    return;
  }
  const remaining = cooldownRemainingMs(readLastSent(), Date.now());
  button.disabled = remaining > 0;
  button.removeAttribute("aria-busy");
  if (remaining > 0) {
    // action-feedback.js marks any button that is disabled after a click as busy; a cooldown is not loading.
    button.classList.remove("is-busy", "is-auto-busy");
    window.setTimeout(() => button.classList.remove("is-busy", "is-auto-busy"), 80);
  }
  label.textContent = remaining > 0 ? copy.wait.replace("{s}", String(Math.ceil(remaining / 1000))) : copy.send;
  if (remaining > 0) resetTimer = window.setTimeout(renderResetButton, 1000);
}

async function handleResetSubmit(event) {
  event.preventDefault();
  if (resetBusy) return;
  const status = document.getElementById("resetStatus");
  if (!services?.auth) {
    status.dataset.tone = "error";
    status.textContent = RESET_COPY[resetLang].generic;
    return;
  }
  resetBusy = true;
  renderResetButton();
  const result = await requestPasswordReset({
    sendPasswordResetEmail,
    auth: services.auth,
    email: document.getElementById("resetEmail").value,
    origin: window.location.origin,
    surface: document.body.dataset.accountSurface === "customer" ? "customer" : "admin",
    lang: resetLang,
    lastSentAt: readLastSent(),
  });
  resetBusy = false;
  if (result.cooldownMs > 0 && result.status !== "cooldown") {
    try { localStorage.setItem(RESET_SENT_KEY, String(Date.now())); } catch { /* cooldown still applies for this page view */ }
  }
  status.dataset.tone = result.status === "sent" ? "ok" : "error";
  status.textContent = result.message;
  ui.resetMessage = resetMessageKey(result.message);
  const resetEmail = document.getElementById("resetEmail");
  if (result.status === "invalid-email") resetEmail.setAttribute("aria-invalid", "true");
  renderResetButton();
  // N1: the send button may be disabled now. Keep focus where the user can act:
  // a sent or rate limited message gets focus, an invalid email returns to the field.
  if (result.status === "sent" || result.status === "rate-limited") status.focus();
  else if (result.status === "invalid-email") resetEmail.focus();
  else status.focus();
}

// Finds which reset message is showing, so a language switch can show it in the other language.
function resetMessageKey(message) {
  const copy = RESET_COPY[resetLang] || RESET_COPY.en;
  const key = Object.keys(copy).find((name) => copy[name] === message);
  return key && !copy[key].includes("{s}") ? key : null;
}

function resetMessageText(key) {
  return (RESET_COPY[resetLang] || RESET_COPY.en)[key] || "";
}

function clearResetStatus() {
  const status = document.getElementById("resetStatus");
  status.textContent = "";
  ui.resetMessage = null;
  delete status.dataset.tone;
}
