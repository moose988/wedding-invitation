// Partner (reseller) applications: businesses that want to sell QD Events
// invitations to their own customers fill in partners.html; platform admins read
// them on partner-applications.html. The same limits are enforced again by
// firestore.rules (match /partnerApplications/{id}), so keep both in step.

export const PARTNER_COLLECTION = "partnerApplications";

export const BUSINESS_TYPES = Object.freeze([
  { id: "event_planner", en: "Event planner", ar: "منظّم فعاليات" },
  { id: "wedding_hall", en: "Wedding hall or venue", ar: "قاعة أفراح أو مكان فعاليات" },
  { id: "print_shop", en: "Printing or cards shop", ar: "مطبعة أو محل بطاقات" },
  { id: "agency", en: "Marketing or design agency", ar: "وكالة تسويق أو تصميم" },
  { id: "other", en: "Other", ar: "أخرى" }
]);

export const SALES_RANGES = Object.freeze([
  { id: "1-10", en: "1 to 10 a month", ar: "من 1 إلى 10 شهريًا" },
  { id: "11-50", en: "11 to 50 a month", ar: "من 11 إلى 50 شهريًا" },
  { id: "51-100", en: "51 to 100 a month", ar: "من 51 إلى 100 شهريًا" },
  { id: "100+", en: "More than 100 a month", ar: "أكثر من 100 شهريًا" }
]);

export const COUNTRIES = Object.freeze([
  { id: "AE", en: "United Arab Emirates", ar: "الإمارات العربية المتحدة" },
  { id: "SA", en: "Saudi Arabia", ar: "المملكة العربية السعودية" },
  { id: "QA", en: "Qatar", ar: "قطر" },
  { id: "KW", en: "Kuwait", ar: "الكويت" },
  { id: "BH", en: "Bahrain", ar: "البحرين" },
  { id: "OM", en: "Oman", ar: "عُمان" },
  { id: "JO", en: "Jordan", ar: "الأردن" },
  { id: "EG", en: "Egypt", ar: "مصر" },
  { id: "LB", en: "Lebanon", ar: "لبنان" },
  { id: "IQ", en: "Iraq", ar: "العراق" },
  { id: "OTHER", en: "Another country", ar: "دولة أخرى" }
]);

export const STATUSES = Object.freeze([
  { id: "new", en: "New" },
  { id: "contacted", en: "Contacted" },
  { id: "approved", en: "Approved" },
  { id: "rejected", en: "Not a fit" }
]);

export const LIMITS = Object.freeze({
  businessName: [2, 160], contactName: [2, 120], email: [5, 254], phone: [6, 24],
  city: [0, 80], licenseNumber: [0, 60], website: [0, 200], otherCountry: [0, 60]
});

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const PHONE_PATTERN = /^\+?[0-9 ()-]{6,24}$/;
const ids = list => list.map(item => item.id);
const text = value => String(value ?? "").replace(/\s+/g, " ").trim();

// Turns raw form values into the exact document the rules accept (without
// createdAt, which the caller adds as a server timestamp). Returns
// { data, errors } where errors maps a field name to a reason key.
export function buildApplication(raw = {}) {
  const data = {
    businessName: text(raw.businessName),
    contactName: text(raw.contactName),
    phone: text(raw.phone),
    whatsappSame: raw.whatsappSame === true || raw.whatsappSame === "on",
    email: text(raw.email).toLowerCase(),
    businessType: text(raw.businessType),
    country: text(raw.country),
    otherCountry: text(raw.otherCountry),
    city: text(raw.city),
    expectedSales: text(raw.expectedSales),
    licenseNumber: text(raw.licenseNumber),
    website: text(raw.website),
    consent: raw.consent === true || raw.consent === "on",
    lang: raw.lang === "ar" ? "ar" : "en",
    status: "new"
  };
  if (data.country !== "OTHER") data.otherCountry = "";
  const errors = {};
  for (const [field, [min, max]] of Object.entries(LIMITS)) {
    if (data[field].length < min || data[field].length > max) errors[field] = data[field].length ? "length" : "required";
  }
  if (!errors.email && !EMAIL_PATTERN.test(data.email)) errors.email = "format";
  if (!errors.phone && !PHONE_PATTERN.test(data.phone)) errors.phone = "format";
  if (!ids(BUSINESS_TYPES).includes(data.businessType)) errors.businessType = "required";
  if (!ids(COUNTRIES).includes(data.country)) errors.country = "required";
  if (data.country === "OTHER" && data.otherCountry.length < 2) errors.otherCountry = "required";
  if (!ids(SALES_RANGES).includes(data.expectedSales)) errors.expectedSales = "required";
  if (!data.consent) errors.consent = "required";
  return { data, errors };
}

export const labelFor = (list, id, lang = "en") => list.find(item => item.id === id)?.[lang] || id || "";
export const countryText = (app, lang = "en") => app.country === "OTHER" ? (app.otherCountry || labelFor(COUNTRIES, "OTHER", lang)) : labelFor(COUNTRIES, app.country, lang);
