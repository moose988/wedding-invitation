import test from "node:test";
import { readFile } from "node:fs/promises";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { collection, deleteDoc, doc, getDoc, getDocs, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";
import { adminDb, seedAdmin } from "./fixtures/admin-session.mjs";

const skip = !process.env.FIRESTORE_EMULATOR_HOST;

test("event deletion tombstones", { skip }, async t => {
  const rules = await readFile(new URL("../firestore.rules", import.meta.url), "utf8");
  const env = await initializeTestEnvironment({ projectId: "demo-deleted-events", firestore: { rules } });
  t.after(() => env.cleanup());
  await env.clearFirestore();
  await seedAdmin(env, "staff");
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    for (const id of ["own", "managed"]) {
      await setDoc(doc(db, "weddings", id), { ownerUserId: "owner" });
    }
  });
  const admin = adminDb(env, "staff");
  const owner = env.authenticatedContext("owner").firestore();
  const customer = env.authenticatedContext("customer").firestore();
  const staffWithoutSession = env.authenticatedContext("staff").firestore();
  const anonymous = env.unauthenticatedContext().firestore();
  const ref = (db, id = "own") => doc(db, "deletedEvents", id);
  const create = (db, id, extra = {}) =>
    setDoc(ref(db, id), { eventId: id, deletedAt: serverTimestamp(), ...extra });

  await t.test("only the owner or admin can record intent", async () => {
    await assertFails(create(customer, "own"));
    await assertFails(create(anonymous, "own"));
    await assertFails(create(owner, "missing"));
    await assertFails(create(owner, "own", { eventId: "managed" }));
    await assertFails(create(admin, "own", { name: "extra" }));
    await assertFails(create(owner, "own", { deletedAt: new Date(0) }));
    await assertSucceeds(create(owner, "own"));
    // This fixture's staff identity has no valid 2FA session; the owner branch
    // must not let it create, even if another rule check also rejects it.
    await assertFails(create(staffWithoutSession, "own"));
    await assertSucceeds(create(admin, "managed"));
  });
  await t.test("owner and admin can get; nobody else can list or mutate", async () => {
    await assertSucceeds(getDoc(ref(admin)));
    await assertSucceeds(getDoc(ref(owner)));
    for (const db of [admin, owner, customer, anonymous]) {
      if (db === customer || db === anonymous) await assertFails(getDoc(ref(db)));
      await assertFails(getDocs(collection(db, "deletedEvents")));
      await assertFails(updateDoc(ref(db), { deletedAt: serverTimestamp() }));
      await assertFails(deleteDoc(ref(db)));
    }
  });
});
