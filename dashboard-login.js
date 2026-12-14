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
import { RESET_COPY, cooldownRemainingMs, pickResetLanguage, requestPasswordReset } from "./password-reset.js?v=20261214-forgot-password-2";

const params = new URLSearchParams(window.location.search);

const elements = {
  loginForm: document.getElementById("loginForm"),
  authStatus: document.getElementById("authStatus"),
  loginEyebrow: document.getElementById("loginEyebrow"),
  loginTitle: document.getElementById("loginTitle"),
  loginDescription: document.getElementById("loginDescription"),
  loginSubmitButton: document.getElementById("loginSubmitButton"),
  loginSubmitLabel: document.getElementById("loginSubmitLabel"),
  passwordInput: document.getElementById("loginPassword"),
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

init();

function init() {
  elements.passwordToggle?.addEventListener("click", togglePasswordVisibility);
  initPasswordReset();
  elements.loginForm?.addEventListener("submit", handleLogin);

  if (!isFirebaseConfigured()) {
    elements.authStatus.textContent = "Firebase is not configured yet. Dashboard access is unavailable.";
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
        elements.authStatus.textContent = "Dashboard sign-in could not be prepared. Please refresh and try again.";
        return false;
      });
  } catch (error) {
    console.error("Firebase session could not be initialized.", error);
    elements.authStatus.textContent = "Firebase sign-in could not be initialized.";
    return;
  }
  const statusMessage = params.get("message");
  if (statusMessage === "signed-out") {
    elements.authStatus.textContent = "You signed out successfully.";
  }
  if (statusMessage === "session-required") {
    elements.authStatus.textContent = "Please sign in to continue to the dashboard.";
  }
  if (statusMessage === "access-denied") {
    elements.authStatus.textContent = "This account does not have dashboard access for that event.";
  }
  if (statusMessage === "missing-wedding") {
    elements.authStatus.textContent = "Please sign in from an event-specific dashboard link.";
  }
  if (statusMessage === "firebase-not-configured") {
    elements.authStatus.textContent = "Firebase is not configured yet. Dashboard access is unavailable.";
  }
}

async function handleLogin(event) {
  event.preventDefault();
  if (!services?.auth || elements.loginSubmitButton.disabled) {
    elements.authStatus.textContent = "Firebase is not ready yet.";
    return;
  }

  const email = event.currentTarget.email.value.trim();
  const password = event.currentTarget.password.value;
  elements.authStatus.textContent = "Signing in...";
  setSubmitLoading(true);

  try {
    if (!(await servicesReady)) return;
    const { user } = await signInWithEmailAndPassword(services.auth, email, password);
    try { await redeemCustomerGrants(accountApi, services.db, user); }
    catch (error) { console.warn("Customer linking will be retried from the event list.", error.code || "unavailable"); }
    services.isAdmin = await isPlatformAdmin(accountApi, services.db, user.uid);
    elements.authStatus.textContent = services.isAdmin ? "Opening All Events..." : "Opening My Events...";
    redirectAfterLogin();
  } catch (error) {
    console.error(error);
    elements.authStatus.textContent = "Sign-in failed. Please check your email and password.";
  } finally {
    if (!isRedirecting) {
      setSubmitLoading(false);
    }
  }
}

function togglePasswordVisibility() {
  const isVisible = elements.passwordInput.type === "text";
  elements.passwordInput.type = isVisible ? "password" : "text";
  elements.passwordToggle.setAttribute("aria-pressed", String(!isVisible));
  elements.passwordToggle.setAttribute("aria-label", isVisible ? "Show password" : "Hide password");
  elements.eyeShow.hidden = !isVisible;
  elements.eyeHide.hidden = isVisible;
}

function setSubmitLoading(isLoading) {
  elements.loginSubmitButton.disabled = isLoading;
  elements.loginSubmitButton.setAttribute("aria-busy", String(isLoading));
  elements.loginSubmitLabel.textContent = isLoading
    ? "Signing in..."
    : "Sign in";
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
  let stored = "";
  try { stored = localStorage.getItem("qd-templates-lang") || ""; } catch { /* storage may be blocked */ }
  resetLang = pickResetLanguage({ query: params.get("lang"), stored, browser: navigator.language });
  const copy = RESET_COPY[resetLang];
  panel.lang = resetLang;
  panel.dir = resetLang === "ar" ? "rtl" : "ltr";
  link.textContent = copy.link;
  if (resetLang === "ar") { link.lang = "ar"; link.dir = "rtl"; }
  document.getElementById("resetTitle").textContent = copy.title;
  document.getElementById("resetDescription").textContent = copy.description;
  document.getElementById("resetEmailLabel").textContent = copy.emailLabel;
  document.getElementById("resetBackButton").textContent = copy.back;
  const support = document.getElementById("resetSupportLink");
  support.textContent = copy.stuck;
  const emailInput = document.getElementById("loginEmail");
  const resetEmail = document.getElementById("resetEmail");
  const updateSupport = () => { support.href = passwordRecoveryUrl(resetEmail.value); };
  resetEmail.addEventListener("input", () => { updateSupport(); clearResetStatus(); });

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
  renderResetButton();
  // The send button is disabled now; keep keyboard and screen reader focus inside the panel.
  status.focus();
}

function clearResetStatus() {
  const status = document.getElementById("resetStatus");
  status.textContent = "";
  delete status.dataset.tone;
}
