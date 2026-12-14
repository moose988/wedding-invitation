// Public partner (reseller) application form. Writes one document to
// partnerApplications without signing in; firestore.rules validates every field.
import { collection, doc, initPublicFirebase, isFirebaseConfigured, serverTimestamp, writeBatch } from "./firebase-public.js";
import { BUSINESS_TYPES, COUNTRIES, PARTNER_COLLECTION, SALES_RANGES, buildApplication } from "./partner-application.js";

const $ = id => document.getElementById(id);
const LANG_KEY = "qd-partners-lang";
const COPY = {
  en: {
    kicker: "Partner programme", title: "Sell our digital invitations",
    lede: "Offer QD Events digital invitations to your own customers. Tell us about your business and our team will contact you.",
    aboutBusiness: "Your business", businessName: "Business name", businessType: "Type of business",
    licenseNumber: "Trade license number", website: "Instagram or website", optional: "Optional",
    contact: "How we reach you", contactName: "Your name", phone: "Phone number", whatsappSame: "My phone number is on WhatsApp",
    email: "Email", market: "Market and volume", country: "Country you will sell in", otherCountry: "Which country?",
    city: "City", expectedSales: "Invitations you expect to sell", choose: "Select",
    consent: "QD Systems may contact me about the partner programme by phone, WhatsApp or email.",
    submit: "Send application", sending: "Sending…", doneTitle: "Application received", doneText: "Thank you. Our team will review your details and contact you soon.",
    fixFields: "Please complete the highlighted fields.", failed: "Your application could not be sent. Check your connection and try again.",
    notReady: "This form is not available right now. Please try again later.", langLabel: "عرض الصفحة بالعربية"
  },
  ar: {
    kicker: "برنامج الشركاء", title: "بِع دعواتنا الرقمية",
    lede: "قدّم دعوات QD Events الرقمية لعملائك. أخبرنا عن نشاطك التجاري وسيتواصل معك فريقنا.",
    aboutBusiness: "نشاطك التجاري", businessName: "اسم النشاط التجاري", businessType: "نوع النشاط",
    licenseNumber: "رقم الرخصة التجارية", website: "إنستغرام أو الموقع الإلكتروني", optional: "اختياري",
    contact: "بيانات التواصل", contactName: "اسمك", phone: "رقم الهاتف", whatsappSame: "رقم هاتفي مسجّل على واتساب",
    email: "البريد الإلكتروني", market: "السوق والحجم", country: "الدولة التي ستبيع فيها", otherCountry: "ما هي الدولة؟",
    city: "المدينة", expectedSales: "عدد الدعوات المتوقع بيعها", choose: "اختر",
    consent: "أوافق على أن تتواصل معي QD Systems بخصوص برنامج الشركاء عبر الهاتف أو واتساب أو البريد الإلكتروني.",
    submit: "إرسال الطلب", sending: "جارٍ الإرسال…", doneTitle: "تم استلام طلبك", doneText: "شكرًا لك. سيراجع فريقنا بياناتك ويتواصل معك قريبًا.",
    fixFields: "يرجى إكمال الحقول المحددة.", failed: "تعذّر إرسال طلبك. تحقق من الاتصال وحاول مرة أخرى.",
    notReady: "هذا النموذج غير متاح حاليًا. يرجى المحاولة لاحقًا.", langLabel: "View the page in English"
  }
};

const form = $("partnerForm");
const state = { lang: readLang(), sending: false, error: "" };

function readLang() {
  try { const saved = localStorage.getItem(LANG_KEY); if (saved === "en" || saved === "ar") return saved; } catch { /* storage may be blocked */ }
  return (navigator.language || "").toLowerCase().startsWith("ar") ? "ar" : "en";
}
const t = key => COPY[state.lang][key];

function fillSelect(name, list) {
  const select = form.elements[name];
  const value = select.value;
  select.querySelectorAll("option[value]:not([value=''])").forEach(option => option.remove());
  for (const item of list) select.add(new Option(item[state.lang], item.id));
  select.value = value;
  select.classList.toggle("is-placeholder", !select.value);
}
function setError(key) {
  state.error = key;
  $("formError").textContent = key ? t(key) : "";
}

function applyLang() {
  document.documentElement.lang = state.lang;
  document.documentElement.dir = state.lang === "ar" ? "rtl" : "ltr";
  document.querySelectorAll("[data-i18n]").forEach(node => { node.textContent = t(node.dataset.i18n); });
  $("langToggle").dataset.active = state.lang;
  $("langToggle").setAttribute("aria-label", t("langLabel"));
  fillSelect("businessType", BUSINESS_TYPES);
  fillSelect("country", COUNTRIES);
  fillSelect("expectedSales", SALES_RANGES);
  if (state.sending) $("submitButton").textContent = t("sending");
  setError(state.error);
}

$("langToggle").addEventListener("click", () => {
  state.lang = state.lang === "ar" ? "en" : "ar";
  try { localStorage.setItem(LANG_KEY, state.lang); } catch { /* ignore */ }
  applyLang();
});

form.addEventListener("change", event => {
  if (event.target.tagName === "SELECT") event.target.classList.toggle("is-placeholder", !event.target.value);
  if (event.target.name === "country") $("otherCountryField").hidden = form.elements.country.value !== "OTHER";
  event.target.closest?.(".pt-field, .pt-check")?.classList.remove("is-invalid");
});
form.addEventListener("input", event => { event.target.closest?.(".pt-field, .pt-check")?.classList.remove("is-invalid"); });

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (state.sending) return;
  setError("");
  form.querySelectorAll(".is-invalid").forEach(node => node.classList.remove("is-invalid"));

  const raw = Object.fromEntries(new FormData(form));
  raw.whatsappSame = form.elements.whatsappSame.checked;
  raw.consent = form.elements.consent.checked;
  raw.lang = state.lang;
  const { data, errors } = buildApplication(raw);
  const bad = Object.keys(errors);
  if (bad.length) {
    for (const name of bad) form.elements[name]?.closest(".pt-field, .pt-check")?.classList.add("is-invalid");
    setError("fixFields");
    form.elements[bad[0]]?.focus();
    return;
  }
  // Bots that fill the hidden field get the thank-you screen and nothing is saved.
  if (String(raw.companySite || "").trim()) { showDone(); return; }
  if (!isFirebaseConfigured()) { setError("notReady"); return; }

  state.sending = true;
  const button = $("submitButton");
  button.disabled = true; button.textContent = t("sending");
  try {
    const { db } = initPublicFirebase();
    const batch = writeBatch(db);
    batch.set(doc(collection(db, PARTNER_COLLECTION)), { ...data, createdAt: serverTimestamp() });
    // Offline, Firestore keeps the write queued and commit() never settles, so
    // stop waiting after a while and let the person try again.
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 20000); });
    try { await Promise.race([batch.commit(), timeout]); } finally { clearTimeout(timer); }
    showDone();
  } catch (error) {
    console.warn("Partner application failed", error?.code || error);
    setError("failed");
  } finally {
    state.sending = false;
    button.disabled = false; button.textContent = t("submit");
  }
});

function showDone() {
  form.hidden = true;
  $("doneView").hidden = false;
  $("doneView").focus();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

applyLang();
