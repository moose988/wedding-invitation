// Partner applications (partners.html): anyone may send one well-formed
// application; only enabled platform admins may read, list, change the status
// of, or delete them. Runs under the Firestore emulator: npm run test:security
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as api from "firebase/firestore";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import { buildApplication, PARTNER_COLLECTION } from "../partner-application.js";

const skip = !process.env.FIRESTORE_EMULATOR_HOST;
const rules = () => readFile(new URL("../firestore.rules", import.meta.url), "utf8");
const FORM = {
  businessName: "  Golden Days Events ", contactName: "Sara Ali", phone: "+971 50 123 4567", whatsappSame: true,
  email: "Sara@GoldenDays.ae", businessType: "event_planner", country: "AE", otherCountry: "ignored", city: "Dubai",
  expectedSales: "11-50", licenseNumber: "CN-123456", website: "@goldendays", consent: true, lang: "en"
};

test("the form builds a clean application and rejects missing or bad fields", () => {
  const { data, errors } = buildApplication(FORM);
  assert.deepEqual(errors, {});
  assert.equal(data.businessName, "Golden Days Events");
  assert.equal(data.email, "sara@goldendays.ae");
  assert.equal(data.otherCountry, "", "another country is only kept when Other is chosen");
  assert.equal(data.status, "new");
  const bad = buildApplication({ ...FORM, businessName: "", email: "nope", phone: "abc", country: "OTHER", otherCountry: "", expectedSales: "lots", consent: false });
  assert.deepEqual(Object.keys(bad.errors).sort(), ["businessName", "consent", "email", "expectedSales", "otherCountry", "phone"]);
  assert.deepEqual(buildApplication({ ...FORM, licenseNumber: "", website: "", city: "" }).errors, {}, "optional fields may be empty");
});

test("anyone may send an application; only enabled platform admins may see or manage it", { skip }, async () => {
  const env = await initializeTestEnvironment({ projectId: "demo-partner-applications", firestore: { rules: await rules() } });
  const valid = (extra = {}) => ({ ...buildApplication(FORM).data, createdAt: api.serverTimestamp(), ...extra });
  try {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await api.setDoc(api.doc(ctx.firestore(), "platformAdmins/admin"), { enabled: true });
      await api.setDoc(api.doc(ctx.firestore(), "platformAdmins/old-admin"), { enabled: false });
    });
    const visitor = env.unauthenticatedContext().firestore();
    const customer = env.authenticatedContext("customer").firestore();
    const admin = env.authenticatedContext("admin").firestore();
    const ref = (db, id) => api.doc(db, PARTNER_COLLECTION, id);

    // The exact write partners.js makes (a batch set on a new id) works signed out and signed in.
    const batch = api.writeBatch(visitor);
    batch.set(ref(visitor, "visitor-app"), valid());
    await assertSucceeds(batch.commit());
    await assertSucceeds(api.setDoc(ref(customer, "customer-app"), valid()));
    await assertSucceeds(api.setDoc(ref(visitor, "other-country"), valid({ country: "OTHER", otherCountry: "Morocco" })));

    // Malformed or tampered applications are refused.
    const refused = [
      { extra: true }, { status: "approved" }, { consent: false }, { businessName: "A" }, { businessName: "x".repeat(161) },
      { email: "not-an-email" }, { phone: "call me" }, { businessType: "bank" }, { country: "US" },
      { country: "OTHER", otherCountry: "" }, { otherCountry: "Morocco" }, { expectedSales: "1000" },
      { licenseNumber: "x".repeat(61) }, { website: 5 }, { whatsappSame: "yes" }, { lang: "fr" },
      { createdAt: new Date("2020-01-01") }
    ];
    for (const [i, extra] of refused.entries()) await assertFails(api.setDoc(ref(visitor, `bad-${i}`), valid(extra)), JSON.stringify(extra));
    const { createdAt, ...noTime } = valid();
    await assertFails(api.setDoc(ref(visitor, "no-time"), noTime));

    // Nobody but an enabled admin can read, list, overwrite or delete applications.
    for (const db of [visitor, customer, env.authenticatedContext("old-admin").firestore()]) {
      await assertFails(api.getDoc(ref(db, "visitor-app")));
      await assertFails(api.getDocs(api.collection(db, PARTNER_COLLECTION)));
      await assertFails(api.setDoc(ref(db, "visitor-app"), valid({ businessName: "Hijacked" })));
      await assertFails(api.updateDoc(ref(db, "visitor-app"), { status: "approved" }));
      await assertFails(api.deleteDoc(ref(db, "visitor-app")));
    }

    // The admin page: list newest first, change only the status, delete.
    const list = await assertSucceeds(api.getDocs(api.query(api.collection(admin, PARTNER_COLLECTION), api.orderBy("createdAt", "desc"), api.limit(25))));
    assert.equal(list.size, 3);
    await assertSucceeds(api.updateDoc(ref(admin, "visitor-app"), { status: "contacted" }));
    await assertFails(api.updateDoc(ref(admin, "visitor-app"), { status: "maybe" }));
    await assertFails(api.updateDoc(ref(admin, "visitor-app"), { businessName: "Edited" }));
    await assertFails(api.setDoc(ref(admin, "admin-made"), valid({ status: "approved" })), "even admins create only new applications");
    await assertSucceeds(api.deleteDoc(ref(admin, "customer-app")));
  } finally { await env.cleanup(); }
});
