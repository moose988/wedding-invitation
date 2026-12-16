// Admin view of partner (reseller) applications sent from partners.html.
// Platform admins only: firestore.rules refuses everyone else, and this page
// sends any other account away before it reads anything.
import { CUSTOMER_ADMIN_REDIRECT } from "./customer-list.js";
import * as api from "./firebase-config.js";
import { platformAdminRecord, ensureStaffSession, endStaffSession } from "./account-access.js";
import { mountAdminHealth } from "./admin-health.js";
import { copyWithFallback, runFromEvent, showToast } from "./action-feedback.js";
import { skeleton } from "./skeleton.js";
import { esc, timeText } from "./admin-api.js";
import { BUSINESS_TYPES, PARTNER_COLLECTION, SALES_RANGES, STATUSES, countryText, labelFor } from "./partner-application.js";

const $ = id => document.getElementById(id);
const PAGE = 25;
const FORM_PATH = "/partners";
const state = { services: null, rows: [], cursor: null, more: false, saving: new Set(), deleting: null };
const errorText = error => error?.message || error?.code || "Please try again.";
const digits = value => String(value || "").replace(/[^0-9]/g, "");

for (const s of STATUSES) $("statusFilter").add(new Option(s.en, s.id));

if (!api.isFirebaseConfigured()) $("loading").textContent = "Firebase is not configured.";
else {
  state.services = api.initFirebase();
  api.onAuthStateChanged(state.services.auth, async user => {
    if (!user) { location.replace("./dashboard-login.html?message=session-required"); return; }
    try {
      const record = await platformAdminRecord(api, state.services.db, user.uid);
      if (!record) { location.replace(CUSTOMER_ADMIN_REDIRECT); return; }
      if (!await ensureStaffSession(api, state.services.auth, user, { record })) return;
      state.user = user;
      void mountAdminHealth(state.services.auth); $("userEmail").textContent = user.email || "Admin";
      $("loading").hidden = true; $("workspace").hidden = false;
      await load(true);
    } catch (error) { $("loading").textContent = `Workspace could not load: ${errorText(error)}`; }
  });
}
$("signOut").onclick = async event => {
  await runFromEvent(event, async () => {
    if (state.user) await endStaffSession(state.user);
    await api.signOut(state.services.auth);
    location.replace("./dashboard-login.html?message=signed-out");
  }, { what: "Signing out", busyLabel: "Signing out…" });
};
document.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => button.closest("dialog").close()));

async function load(reset) {
  $("status").textContent = "Loading applications…"; $("retry").hidden = true;
  if (reset) $("list").innerHTML = skeleton.rows(4, "Loading applications…");
  try {
    const parts = [api.collection(state.services.db, PARTNER_COLLECTION), api.orderBy("createdAt", "desc"), ...(!reset && state.cursor ? [api.startAfter(state.cursor)] : []), api.limit(PAGE)];
    const snapshot = await api.getDocs(api.query(...parts));
    const rows = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    state.rows = reset ? rows : [...state.rows, ...rows];
    state.cursor = snapshot.docs.at(-1) || state.cursor; state.more = snapshot.docs.length === PAGE;
    render();
  } catch (error) { $("status").textContent = `Applications could not load: ${errorText(error)}`; $("retry").hidden = false; $("list").innerHTML = ""; }
}

function render() {
  const term = $("search").value.trim().toLowerCase(), status = $("statusFilter").value;
  const rows = state.rows.filter(a => (!status || a.status === status)
    && `${a.businessName} ${a.contactName} ${a.phone} ${a.email} ${a.city} ${countryText(a)}`.toLowerCase().includes(term));
  $("status").textContent = state.rows.length ? `${rows.length} application${rows.length === 1 ? "" : "s"} shown${state.more ? " · filters cover loaded applications only" : ""}` : "";
  $("loadMore").hidden = !state.more;
  $("list").innerHTML = rows.length ? rows.map(card).join("")
    : `<div class="customer-empty"><strong>${state.rows.length ? "No matching applications" : "No applications yet"}</strong><p>${state.rows.length ? "Try another search or status." : "Copy the form link and send it to businesses."}</p></div>`;
}

function card(a) {
  const phone = digits(a.phone), busy = state.saving.has(a.id);
  const facts = [
    ["Contact", a.contactName], ["Phone", `${a.phone}${a.whatsappSame ? " (WhatsApp)" : ""}`], ["Email", a.email],
    ["Business type", labelFor(BUSINESS_TYPES, a.businessType)], ["Country", [a.city, countryText(a)].filter(Boolean).join(", ")],
    ["Expected sales", labelFor(SALES_RANGES, a.expectedSales)], ["Trade license", a.licenseNumber || "Not given"],
    ["Instagram or website", a.website || "Not given"], ["Sent", timeText(a.createdAt) || "Just now"], ["Form language", a.lang === "ar" ? "Arabic" : "English"]
  ];
  return `<article class="customer-card partner-card"><div class="customer-identity"><div class="customer-avatar" aria-hidden="true">${esc((a.businessName || "?").slice(0, 1).toUpperCase())}</div><div class="customer-info">
    <h2 dir="auto">${esc(a.businessName)}</h2>
    <dl class="partner-facts">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd dir="auto">${esc(v)}</dd></div>`).join("")}</dl>
  </div></div>
  <div class="customer-actions partner-actions">
    <label class="partner-status"><span class="sr-only">Status for ${esc(a.businessName)}</span><select data-status="${esc(a.id)}" ${busy ? "disabled" : ""}>${STATUSES.map(s => `<option value="${s.id}" ${s.id === a.status ? "selected" : ""}>${esc(s.en)}</option>`).join("")}</select></label>
    ${a.whatsappSame && phone ? `<a class="secondary-button" href="https://wa.me/${esc(phone)}" target="_blank" rel="noopener noreferrer">WhatsApp</a>` : ""}
    ${phone ? `<a class="secondary-button" href="tel:${esc(a.phone.replace(/[^0-9+]/g, ""))}">Call</a>` : ""}
    <a class="secondary-button" href="mailto:${esc(a.email)}">Email</a>
    <button class="secondary-button delete-customer" data-delete="${esc(a.id)}" type="button" aria-label="Delete the application from ${esc(a.businessName)}">Delete</button>
  </div></article>`;
}

$("search").oninput = render;
$("statusFilter").onchange = render;
$("retry").onclick = () => load(true);
$("loadMore").onclick = () => load(false);

$("list").addEventListener("change", async event => {
  const select = event.target.closest("[data-status]"); if (!select) return;
  const row = state.rows.find(a => a.id === select.dataset.status); if (!row) return;
  const previous = row.status, next = select.value;
  state.saving.add(row.id); select.disabled = true;
  try {
    await api.updateDoc(api.doc(state.services.db, PARTNER_COLLECTION, row.id), { status: next });
    row.status = next; showToast(`Marked ${row.businessName} as ${labelFor(STATUSES, next)}.`, "success");
  } catch (error) { row.status = previous; showToast(`Status was not saved: ${errorText(error)}`, "error"); }
  finally { state.saving.delete(row.id); render(); }
});

$("list").addEventListener("click", event => {
  const button = event.target.closest("[data-delete]"); if (!button) return;
  const row = state.rows.find(a => a.id === button.dataset.delete); if (!row) return;
  state.deleting = row; $("deleteName").textContent = row.businessName;
  $("deleteForm").querySelector(".form-error").textContent = "";
  $("deleteDialog").showModal();
});
$("deleteForm").onsubmit = async event => {
  event.preventDefault(); const form = event.currentTarget, row = state.deleting; if (!row) return;
  const submit = form.querySelector('[type="submit"]'); if (submit.disabled) return;
  submit.disabled = true;
  try {
    await api.deleteDoc(api.doc(state.services.db, PARTNER_COLLECTION, row.id));
    state.rows = state.rows.filter(a => a.id !== row.id); state.deleting = null;
    $("deleteDialog").close(); render(); showToast("Application deleted.", "success");
  } catch (error) { form.querySelector(".form-error").textContent = `Could not delete: ${errorText(error)}`; }
  finally { submit.disabled = false; }
};

$("copyLink").onclick = async () => {
  const link = `${location.origin}${FORM_PATH}`;
  if (await copyWithFallback(link, { title: "Partner form link" })) showToast(`Copied ${link}`, "success");
};
