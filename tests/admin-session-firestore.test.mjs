import test from "node:test";
import { readFile } from "node:fs/promises";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { collection, doc, getDoc, getDocs, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";
import { adminDb, seedAdmin } from "./fixtures/admin-session.mjs";

const skip = !process.env.FIRESTORE_EMULATOR_HOST;

test("staff Firestore sessions", { skip }, async t => {
  const rules = await readFile(new URL("../firestore.rules", import.meta.url), "utf8");
  const env = await initializeTestEnvironment({ projectId: "demo-admin-session", firestore: { rules } });
  t.after(() => env.cleanup());
  await env.clearFirestore();
  const claims = await seedAdmin(env, "staff");
  await seedAdmin(env, "expired", { until: Math.floor(Date.now() / 1000) - 60 });
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    for (const [id, ownerUserId] of [["private", "owner"], ["owned", "staff"], ["shared", "owner"]]) {
      await setDoc(doc(db, "weddings", id), { ownerUserId, eventCategory: "celebration", status: "active" });
    }
    for (const uid of ["staff", "customer"]) {
      await setDoc(doc(db, "weddings/shared/dashboardUsers", uid), {
        role: "customer", canViewDashboard: true, canEditSeating: true, seatingOnly: false,
      });
    }
    for (const path of ["adminChallenges/staff", "adminRate/staff", "adminBackupCodes/staff"]) await setDoc(doc(db, path), { count: 1 });
  });

  const live = adminDb(env, "staff");
  const pending = adminDb(env, "staff", {});
  const customer = env.authenticatedContext("customer").firestore();
  const anonymous = env.unauthenticatedContext().firestore();
  const read = (db, id) => getDoc(doc(db, "weddings", id));
  const edit = (db, id) => updateDoc(doc(db, "weddings", id), { status: "draft", updatedAt: serverTimestamp() });
  const layout = db => updateDoc(doc(db, "weddings/shared"), { hallObjects: [], updatedAt: serverTimestamp() });

  for (const [name, db, check] of [
    ["live", live, assertSucceeds],
    ["missing claims", pending, assertFails],
    ["wrong sid", adminDb(env, "staff", { ...claims, admin2faSid: "other" }), assertFails],
    ["expired", adminDb(env, "expired"), assertFails],
    ["different expiry", adminDb(env, "staff", { ...claims, admin2faUntil: claims.admin2faUntil + 1 }), assertFails],
  ]) {
    await t.test(name, async () => {
      await check(read(db, "private"));
      await check(setDoc(doc(db, "siteSettings/templateShowcase"), {
        hidden: [], whatsapp: "", updatedAt: serverTimestamp(), updatedBy: name === "expired" ? "expired" : "staff",
      }));
    });
  }

  await t.test("pending staff cannot use ownership or membership", async () => {
    await assertFails(read(pending, "owned"));
    await assertFails(edit(pending, "owned"));
    await assertFails(read(pending, "shared"));
    await assertFails(layout(pending));
    await assertFails(getDoc(doc(pending, "weddings/shared/dashboardUsers/staff")));
  });
  await t.test("staff can check their own identity before login completes", async () => {
    await assertSucceeds(getDoc(doc(pending, "platformAdmins/staff")));
    await assertFails(getDoc(doc(pending, "platformAdmins/expired")));
    for (const db of [live, pending, customer, anonymous]) {
      await assertFails(getDocs(collection(db, "platformAdmins")));
      await assertFails(setDoc(doc(db, "platformAdmins/staff"), { enabled: true }));
    }
  });
  await t.test("challenge, backup and rate records are server-only", async () => {
    for (const db of [live, customer, anonymous]) {
      for (const path of ["adminChallenges/staff", "adminRate/staff", "adminBackupCodes/staff"]) {
        await assertFails(getDoc(doc(db, path)));
        await assertFails(setDoc(doc(db, path), { count: 0 }));
      }
    }
  });
  await t.test("ordinary owners and customers retain access", async () => {
    const owner = env.authenticatedContext("owner").firestore();
    await assertSucceeds(read(owner, "private"));
    await assertSucceeds(edit(owner, "private"));
    await assertSucceeds(read(customer, "shared"));
    await assertSucceeds(layout(customer));
  });
});
