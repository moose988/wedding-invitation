import { staffTwoStep } from "./account-access.js";

export const securityCopy = {
  en: {
    security: "Security", title: "Emergency code", label: "Emergency code (4 digits)",
    toggle: "Use an emergency code", set: "Set your emergency code", change: "Change code",
    keep: "Keep code", help: "Use this code only if sign in emails stop working.",
    repeat: "Enter the code again", save: "Save code", mismatch: "Enter the same 4 digits twice.",
    locked: "Your emergency code is locked after 3 wrong tries. The other admin can unlock it.",
    missing: "You have no emergency code yet. Sign in with the email code to set one.",
    wrong: "That emergency code is incorrect. Tries left: {n}.",
    used: "emergency code used at", lockEvent: "3 wrong emergency codes, code locked at",
    ack: "It was me", unlock: "Unlock code", recent: "Recent alerts", none: "No pending alerts.",
    close: "Close", saved: "Your emergency code was saved.", unlocked: "Code unlocked.",
    retry: "Try again", failed: "Something went wrong. Please try again.", admin: "Admin"
  },
  ar: {
    security: "الأمان", title: "رمز الطوارئ", label: "رمز الطوارئ (4 أرقام)",
    toggle: "استخدام رمز الطوارئ", set: "عيّن رمز الطوارئ", change: "تغيير الرمز",
    keep: "الاحتفاظ بالرمز", help: "استخدم هذا الرمز فقط إذا توقفت رسائل تسجيل الدخول عن الوصول.",
    repeat: "أدخل الرمز مرة أخرى", save: "حفظ الرمز", mismatch: "أدخل الأرقام الأربعة نفسها مرتين.",
    locked: "تم قفل رمز الطوارئ بعد 3 محاولات خاطئة. يمكن للمسؤول الآخر فتحه.",
    missing: "لم تعيّن رمز الطوارئ بعد. سجّل الدخول برمز البريد الإلكتروني لتعيينه.",
    wrong: "رمز الطوارئ غير صحيح. المحاولات المتبقية: {n}.",
    used: "تم استخدام رمز الطوارئ في", lockEvent: "تم قفل رمز الطوارئ بعد 3 محاولات خاطئة في",
    ack: "كنت أنا", unlock: "فتح الرمز", recent: "آخر التنبيهات", none: "لا توجد تنبيهات معلقة.",
    close: "إغلاق", saved: "تم حفظ رمز الطوارئ.", unlocked: "تم فتح الرمز.",
    retry: "حاول مرة أخرى", failed: "حدث خطأ. يرجى المحاولة مرة أخرى.", admin: "المسؤول"
  }
};

export function digits(value) {
  return value.replace(/[٠-٩۰-۹]/g, digit => digit.charCodeAt(0) % 16).replace(/\D/g, "");
}

export function matchingCode(code, repeat) {
  return /^\d{4}$/.test(code) && code === repeat;
}

export function nextStep(hasCode, backup) {
  if (typeof hasCode !== "boolean") return "retry";
  if (!hasCode) return "set";
  return backup ? "choice" : "done";
}

export function alertText(event, lang) {
  const copy = securityCopy[lang];
  const email = event.email || "";
  const masked = email.includes("@") ? email[0] + "***" + email.slice(email.lastIndexOf("@")) : copy.admin;
  const time = new Intl.DateTimeFormat(lang === "ar" ? "ar-AE" : "en-GB", {
    dateStyle: "medium", timeStyle: "short"
  }).format(event.at);
  return `\u2068${masked}\u2069: ${event.type === "emergency-locked" ? copy.lockEvent : copy.used} ${time}`;
}

export function alertActions(event) {
  const actions = [{ action: "ack-alert", id: event.id }];
  if (event.type === "emergency-locked") actions.push({ action: "unlock-emergency", uid: event.uid });
  return actions;
}

function element(tag, text = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function mountSecurity(user) {
  const open = document.getElementById("staffSecurity");
  const banners = document.getElementById("securityAlerts");
  const dialog = document.getElementById("securityDialog");
  let preferred;
  try { preferred = localStorage.getItem("qd-templates-lang"); } catch {}
  const lang = (new URLSearchParams(location.search).get("lang") || preferred || navigator.language).startsWith("ar") ? "ar" : "en";
  const copy = securityCopy[lang];
  for (const node of [open, banners, dialog]) {
    node.lang = lang;
    node.dir = lang === "ar" ? "rtl" : "ltr";
  }
  open.textContent = copy.security;
  open.hidden = false;
  const form = element("form");
  const close = element("button", copy.close);
  close.type = "button";
  close.onclick = () => dialog.close();
  const title = element("h2", copy.security);
  title.id = "securityTitle";
  form.append(close, title, element("p", copy.help));
  const fields = [copy.label, copy.repeat].map(text => {
    const label = element("label", text);
    const input = Object.assign(element("input"), {
      type: "password", inputMode: "numeric", maxLength: 4, autocomplete: "off", dir: "ltr"
    });
    input.oninput = () => { input.value = digits(input.value); message.textContent = ""; };
    label.append(input);
    form.append(label);
    return input;
  });
  const save = element("button", copy.save);
  const message = element("p");
  message.setAttribute("role", "status");
  const history = element("div");
  form.append(save, message, element("h3", copy.recent), history);
  dialog.replaceChildren(form);
  open.onclick = () => dialog.showModal();
  dialog.onclose = () => { form.reset(); message.textContent = ""; };
  form.onsubmit = async event => {
    event.preventDefault();
    const [code, repeat] = fields.map(field => field.value);
    if (!matchingCode(code, repeat)) {
      message.textContent = copy.mismatch;
      return;
    }
    save.disabled = true;
    const { ok } = await staffTwoStep(user, { action: "set-emergency", code });
    save.disabled = false;
    if (ok) form.reset();
    message.textContent = ok ? copy.saved : copy.failed;
  };

  function showAlert(event) {
    const row = element("div");
    const text = alertText(event, lang);
    history.append(element("p", text));
    const result = element("span");
    row.append(element("strong", text));
    for (const body of alertActions(event)) {
      const unlock = body.action === "unlock-emergency";
      const button = element("button", unlock ? copy.unlock : copy.ack);
      button.onclick = async () => {
        const buttons = row.querySelectorAll("button");
        buttons.forEach(item => item.disabled = true);
        const { ok } = await staffTwoStep(user, body);
        buttons.forEach(item => item.disabled = false);
        if (!ok) result.textContent = copy.failed;
        else if (unlock) {
          button.remove();
          result.textContent = copy.unlocked;
        } else row.remove();
      };
      row.append(button);
    }
    row.append(result);
    banners.append(row);
  }

  async function load() {
    const { ok, data } = await staffTwoStep(user, { action: "status" });
    if (open.onclick !== launch) return;
    banners.replaceChildren();
    history.replaceChildren();
    if (!ok || !Array.isArray(data?.alerts)) {
      const retry = element("button", copy.retry);
      retry.onclick = () => { retry.disabled = true; void load(); };
      const warning = element("div", copy.failed);
      warning.append(retry);
      banners.append(warning);
      history.textContent = copy.failed;
      return;
    }
    if (!data.alerts.length) history.textContent = copy.none;
    data.alerts.forEach(showAlert);
  }
  const launch = open.onclick;
  void load();
  return () => {
    open.hidden = true;
    open.onclick = null;
    dialog.close();
    dialog.replaceChildren();
    banners.replaceChildren();
  };
}
