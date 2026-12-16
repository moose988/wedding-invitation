import { digits, matchingCode, nextStep, securityCopy } from "./staff-security.js?v=20261216-emergency-1";
import {
  needsNewPassword, saveNewPassword, validateNewPassword, applyPasswordSetupCopy,
  errorKeyForCode, FIRST_PASSWORD_COPY,
} from "./first-password.js?v=20261216-first-password-2";
import {
  getIdTokenResult,
  signInWithCustomToken,
  initFirebase,
  isFirebaseConfigured,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
} from "./firebase-config.js";
import {
  initializeFirebaseServicesForRoute,
  waitForFirebaseSessionPersistence,
} from "./firebase-service-scopes.js";

import * as accountApi from "./firebase-config.js";
import { isPlatformAdmin, redeemCustomerGrants, staffSessionValid, staffTwoStep } from "./account-access.js";
import { photoBucketReturn, soleBucketTarget } from "./photo-bucket/return-link.js";
import { passwordRecoveryUrl } from "./login-recovery.js?v=2";
import { RESET_COPY, cooldownRemainingMs, requestPasswordReset } from "./password-reset.js?v=20261214-forgot-password-2";
import { LANG_KEY, applyStaticCopy, initialLanguage, loginCopy, signInErrorKey, validateLogin } from "./login-i18n.js?v=20261216-staff-code-2";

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

const setup = {
  dialog: document.getElementById("passwordSetupDialog"),
  form: document.getElementById("passwordSetupForm"),
  password: document.getElementById("setupPassword"),
  confirm: document.getElementById("setupConfirm"),
  toggle: document.querySelector("[data-setup-toggle]"),
  submit: document.getElementById("setupSubmit"),
  signOut: document.getElementById("setupSignOut"),
  status: document.getElementById("setupStatus"),
  user: null,
  errors: {},
  message: null,
};

const staff = {
  repeat: document.getElementById("staffRepeat"),
  step: "verify",
  panel: document.getElementById("staffCodePanel"),
  title: document.getElementById("staffTitle"),
  toggle: document.getElementById("staffBackupToggle"),
  backup: false,
  input: document.getElementById("staffCode"),
  confirm: document.getElementById("staffConfirm"),
  resend: document.getElementById("staffResend"),
  leave: document.getElementById("staffSwitch"),
  status: document.getElementById("staffStatus"),
  description: document.getElementById("staffDescription"),
  heading: document.querySelector(".planner-login__card-heading"),
  busy: false, to: "", resendAt: 0, timer: 0, error: null,
};

init();

function init() {
  ui.lang = initialLanguage(window);
  resetLang = ui.lang;
  applyStaticCopy(document, ui.lang);
  applyPasswordSetupCopy(document, ui.lang);
  elements.langToggle?.addEventListener("click", toggleLanguage);
  elements.passwordToggle?.addEventListener("click", togglePasswordVisibility);
  setup.dialog.addEventListener("cancel", event => event.preventDefault());
  setup.toggle.addEventListener("click", () => setSetupVisible(setup.password.type !== "text"));
  setup.form.addEventListener("submit", handlePasswordSetup);
  setup.signOut.addEventListener("click", () => leaveSetup("signedOut", "ok"));
  initFieldChecks();
  initPasswordReset();
  if (staff.panel) initStaffCode();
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
    servicesReady.then(async ready => {
      if (!ready) return;
      const user = services.auth.currentUser;
      try {
        if (user && await needsNewPassword(user) && services.auth.currentUser === user && !setup.dialog.open) {
          openPasswordSetup(user);
        }
      } catch {
        console.warn("Could not check password setup.");
      }
    });
  } catch (error) {
    console.error("Firebase session could not be initialized.", error);
    setStatus("initFailed", "error");
    return;
  }
  const statusMessage = {
    "signed-out": ["signedOut", "ok"],
    "session-required": ["sessionRequired", "info"],
    "staff-session": ["staffSessionEnded", "info"],
    "access-denied": ["accessDenied", "error"],
    "missing-wedding": ["missingWedding", "info"],
    "firebase-not-configured": ["notConfigured", "error"],
  }[params.get("message")];
  if (statusMessage) setStatus(...statusMessage);
}

async function handleLogin(event) {
  event.preventDefault();
  if (elements.loginSubmitButton.disabled || staff.busy) return;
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
    if (await needsNewPassword(user)) {
      setSubmitLoading(false);
      setStatus(null);
      openPasswordSetup(user);
      return;
    }
    await finishLogin(user);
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

async function finishLogin(fresh) {
  services.isAdmin = await isPlatformAdmin(accountApi, services.db, fresh.uid);
  if (services.isAdmin && !staffSessionValid(await getIdTokenResult(fresh, true))) {
    if (!staff.panel) return setStatus("staffUnavailable", "error");
    return requestStaffCode("send");
  }
  completeLogin();
}

function completeLogin() {
  clearTimeout(staff.timer);
  setStatus(services.isAdmin ? "openingAdmin" : "openingCustomer", "ok");
  redirectAfterLogin();
}

function initStaffCode() {
  function enterCode(value) {
    if (staff.busy) return;
    staff.input.value = digits(value).slice(0, staff.input.maxLength);
    staff.error = null;
    renderStaff();
    if (!staff.backup && staff.input.value.length === 6) requestStaffCode("verify");
  }
  staff.input.addEventListener("input", () => enterCode(staff.input.value));
  // Strip separators before the browser applies maxlength.
  staff.input.addEventListener("paste", event => {
    event.preventDefault();
    const text = event.clipboardData.getData("text");
    enterCode(text);
  });
  staff.input.addEventListener("keydown", event => {
    if (event.key === "Enter") staff.confirm.click();
  });
  staff.toggle.addEventListener("click", () => {
    if (staff.step === "choice") staff.step = "set";
    else setBackupMode(!staff.backup);
    renderStaff();
    staff.input.focus();
  });
  staff.repeat.addEventListener("input", () => {
    staff.repeat.value = digits(staff.repeat.value);
    staff.error = null;
    renderStaff();
  });
  staff.repeat.addEventListener("keydown", event => {
    if (event.key === "Enter") staff.confirm.click();
  });
  staff.confirm.addEventListener("click", () => {
    if (staff.step === "choice") return completeLogin();
    if (staff.step === "retry") return checkEmergency();
    if (staff.step === "set") {
      if (!matchingCode(staff.input.value, staff.repeat.value)) {
        staff.error = { key: "mismatch" };
        renderStaff();
        return staff.repeat.focus();
      }
      return requestStaffCode("set-emergency");
    }
    return requestStaffCode(staff.backup ? "backup" : "verify");
  });
  staff.resend.addEventListener("click", () => requestStaffCode("send"));
  staff.leave.addEventListener("click", () => leaveStaffStep("signedOut", "ok"));
}

function setBackupMode(backup) {
  staff.backup = backup;
  staff.error = null;
  staff.input.value = "";
  staff.repeat.value = "";
  staff.input.maxLength = backup ? 4 : 6;
  staff.input.inputMode = "numeric";
  staff.input.type = backup ? "password" : "text";
  staff.input.autocomplete = backup ? "off" : "one-time-code";
  staff.input.pattern = backup ? "\\d{4}" : "\\d{6}";
  staff.resend.hidden = backup;
}

function renderResend() {
  clearTimeout(staff.timer);
  if (staff.backup) return;
  const seconds = Math.max(0, Math.ceil((staff.resendAt - Date.now()) / 1000));
  const copy = loginCopy(ui.lang, surface());
  const time = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  staff.resend.disabled = staff.busy || seconds > 0;
  staff.resend.textContent = seconds ? copy.staffCountdown.replace("{time}", time) : copy.staffResend;
  if (seconds) staff.timer = setTimeout(renderResend, 1000);
}

function renderStaff() {
  const copy = loginCopy(ui.lang, surface());
  const words = securityCopy[ui.lang];
  const verify = staff.step === "verify";
  const setting = staff.step === "set";
  const choice = staff.step === "choice";
  staff.title.textContent = setting ? words.set : staff.backup ? words.title : copy.staffTitle;
  staff.input.parentElement.hidden = !verify && !setting;
  staff.input.labels[0].textContent = staff.backup ? words.label : copy.staffLabel;
  staff.repeat.parentElement.hidden = !setting;
  staff.repeat.labels[0].textContent = words.repeat;
  staff.toggle.hidden = !verify && !choice;
  staff.toggle.textContent = choice ? words.change : staff.backup ? copy.staffEmailToggle : words.toggle;
  staff.toggle.disabled = staff.busy;
  staff.description.textContent = setting || choice ? words.help : !staff.backup && staff.to
    ? copy.staffBody.replace("{to}", () => "\u2066" + staff.to + "\u2069") : "";
  staff.repeat.readOnly = staff.input.readOnly = staff.leave.disabled = staff.busy;
  staff.confirm.firstElementChild.textContent = setting ? words.save : choice ? words.keep : verify ? copy.staffConfirm : words.retry;
  staff.confirm.disabled = staff.busy || (verify && staff.input.value.length !== staff.input.maxLength)
    || (setting && (staff.input.value.length !== 4 || staff.repeat.value.length !== 4));
  staff.confirm.setAttribute("aria-busy", String(staff.busy));
  staff.confirm.querySelector(".planner-login__spinner").hidden = !staff.busy;
  staff.confirm.querySelector(".planner-login__submit-arrow").hidden = staff.busy;
  const error = staff.error;
  staff.status.textContent = error ? (words[error.key] || copy[error.key]).replace("{n}", error.triesLeft)
    .replace("{minutes}", Math.max(1, Math.ceil((error.retryAfter || 60) / 60))) : "";
  renderResend();
}

async function leaveStaffStep(key, tone) {
  clearTimeout(staff.timer);
  staff.busy = false;
  staff.to = "";
  staff.resendAt = 0;
  staff.step = "verify";
  setBackupMode(false);
  staff.panel.hidden = true;
  staff.heading.hidden = elements.loginForm.hidden = elements.authStatus.hidden = false;
  elements.passwordInput.value = "";
  try {
    await signOut(services.auth);
  } catch (error) {
    setStatus("staffNetwork", "error");
    elements.emailInput.focus();
    return;
  }
  setStatus(key, tone);
  elements.emailInput.focus();
}

async function checkEmergency() {
  staff.busy = true;
  renderStaff();
  const { ok, data } = await staffTwoStep(services.auth.currentUser, { action: "status" });
  staff.step = nextStep(ok ? data?.hasEmergencyCode : undefined, staff.usedEmergency);
  if (staff.step === "done") return completeLogin();
  if (data?.code === "TWO_STEP_REQUIRED") return leaveStaffStep("staffReauth", "info");
  setBackupMode(true);
  staff.busy = false;
  if (staff.step === "retry") staff.error = { key: "failed" };
  renderStaff();
  (staff.step === "set" ? staff.input : staff.confirm).focus();
}

async function requestStaffCode(action) {
  if (staff.busy) return;
  staff.busy = true;
  staff.error = null;
  if (!staff.panel.hidden) renderStaff();
  const body = action !== "send" ? { action, code: staff.input.value } : { action };
  const { auth } = services;
  const { ok, data } = await staffTwoStep(auth.currentUser, body);
  if (ok && action === "set-emergency") return completeLogin();
  if (ok && data?.customToken) {
    try {
      await signInWithCustomToken(auth, data.customToken);
      if (staffSessionValid(await getIdTokenResult(auth.currentUser, true))) {
        if (action === "send") return completeLogin();
        staff.usedEmergency = action === "backup";
        return checkEmergency();
      }
    } catch (error) {
      if (error.code === "auth/network-request-failed") staff.error = { key: "staffNetwork" };
    }
    staff.error ||= { key: "staffUnavailable" };
  } else if (data?.code === "REAUTH_REQUIRED" || data?.code === "TWO_STEP_REQUIRED") {
    return leaveStaffStep("passwordReauth", "info");
  } else if (ok && data?.sent) {
    staff.to = data.to;
    const deadline = Number(data.resendAt) || Date.parse(data.resendAt);
    staff.resendAt = deadline < 1e12 ? deadline * 1000 : deadline || Date.now() + 60000;
  } else {
    const keys = {
      EMERGENCY_WRONG: "wrong", EMERGENCY_LOCKED: "locked", EMERGENCY_NOT_SET: "missing",
      CODE_WRONG: "staffWrong", CODE_EXPIRED: "staffExpired", RATE_LIMITED: "staffLimited",
      LOCKED: "staffLocked", MAIL_FAILED: "staffMail", NOT_CONFIGURED: "staffUnavailable",
      NETWORK: "staffNetwork",
    };
    staff.error = { ...data, key: keys[data?.code] || "unexpected" };
    if (data?.retryAfter) staff.resendAt = Math.max(staff.resendAt, Date.now() + data.retryAfter * 1000);
  }
  staff.busy = false;
  elements.passwordInput.value = "";
  setStatus(null);
  staff.heading.hidden = elements.loginForm.hidden = elements.authStatus.hidden = true;
  document.getElementById("resetPanel").hidden = true;
  staff.panel.hidden = false;
  if (action === "send" || data?.code === "EMERGENCY_WRONG" || data?.code === "CODE_WRONG" || data?.code === "CODE_EXPIRED") staff.input.value = "";
  renderStaff();
  if (data?.code === "MAIL_FAILED") staff.toggle.focus();
  else (staff.error ? staff.status : staff.input).focus();
}

function openPasswordSetup(user) {
  setup.user = user;
  elements.passwordInput.value = "";
  setup.form.reset();
  setup.errors = {};
  setup.message = null;
  setSetupVisible(false);
  setSetupBusy(false);
  setup.dialog.showModal();
  setup.password.focus();
}

function setSetupVisible(visible) {
  setup.password.type = setup.confirm.type = visible ? "text" : "password";
  setup.toggle.querySelector("[data-eye-show]").hidden = visible;
  setup.toggle.querySelector("[data-eye-hide]").hidden = !visible;
  setup.toggle.setAttribute("aria-pressed", String(visible));
  setup.toggle.dataset.i18nSetupAria = visible ? "hide" : "show";
  setup.toggle.setAttribute("aria-label", FIRST_PASSWORD_COPY[ui.lang][setup.toggle.dataset.i18nSetupAria]);
}

function renderSetup() {
  const copy = FIRST_PASSWORD_COPY[ui.lang];
  for (const field of ["password", "confirm"]) {
    const input = setup[field];
    const key = setup.errors[field];
    input.setAttribute("aria-invalid", String(Boolean(key)));
    document.getElementById(input.id + "Error").textContent = copy[key] || "";
  }
  document.getElementById("setupPasswordHint").hidden = Boolean(setup.errors.password);
  setup.status.textContent = copy[setup.message] || "";
  setup.status.dataset.tone = setup.message && setup.message !== "saved" ? "error" : "info";
  document.getElementById("setupSubmitLabel").textContent = setup.submit.disabled ? copy.saving : copy.save;
}

function setSetupBusy(busy) {
  setup.submit.disabled = setup.signOut.disabled = setup.toggle.disabled = busy;
  setup.password.readOnly = setup.confirm.readOnly = busy;
  setup.submit.setAttribute("aria-busy", String(busy));
  setup.submit.querySelector(".planner-login__spinner").hidden = !busy;
  setup.submit.querySelector(".planner-login__submit-arrow").hidden = busy;
  renderSetup();
}

function closeSetup() {
  setup.form.reset();
  setup.user = null;
  setup.dialog.close();
  setSetupBusy(false);
}

async function leaveSetup(key, tone) {
  setup.submit.disabled = setup.signOut.disabled = true;
  await signOut(services.auth).catch(() => {});
  closeSetup();
  setStatus(key, tone);
  elements.emailInput.focus();
}

async function handlePasswordSetup(event) {
  event.preventDefault();
  if (setup.submit.disabled) return;
  setSetupVisible(false);
  const user = setup.user;
  const password = setup.password.value;
  setup.message = null;
  setup.errors = validateNewPassword({ password, confirm: setup.confirm.value });
  if (setup.errors.password || setup.errors.confirm) {
    renderSetup();
    (setup.errors.password ? setup.password : setup.confirm).focus();
    return;
  }

  setSetupBusy(true);
  let alreadyDone = false;
  try {
    await saveNewPassword(user, password);
  } catch (error) {
    const key = errorKeyForCode(error.code);
    if (key === "reauth") return leaveSetup("passwordReauth", "info");
    if (key) {
      setup.message = key;
      setSetupBusy(false);
      return;
    }
    alreadyDone = true;
  }

  setup.message = "saved";
  renderSetup();
  try {
    if (alreadyDone) await user.getIdToken(true);
    const fresh = alreadyDone ? user : (await signInWithEmailAndPassword(services.auth, user.email, password)).user;
    closeSetup();
    await finishLogin(fresh);
  } catch (error) {
    if (setup.dialog.open) closeSetup();
    setStatus(signInErrorKey(error.code), "error");
    elements.emailInput.focus();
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
  applyPasswordSetupCopy(document, ui.lang);
  renderDynamicCopy();
}

function renderDynamicCopy() {
  renderSetup();
  if (staff.panel && !staff.panel.hidden) renderStaff();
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
