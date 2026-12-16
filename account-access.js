// The directory helps administrators find UIDs. Only canonical event memberships
// grant event access; neither directory entries nor discovery cards do so.
export const CUSTOMER_VIEWS = Object.freeze(["overview", "guests", "seating", "settings", "exports"]);

export function customerMembership(userId, email, timestamp) {
  return {
    userId, email: email.trim().toLowerCase(), role: "customer",
    canViewDashboard: true, canEditGuests: true, canEditSeating: true,
    canEditEventDetails: true, canViewEventSettings: true, canExport: true,
    canCheckIn: false, canManageUsers: false, seatingOnly: false, allowedSide: "all",
    allowedViews: [...CUSTOMER_VIEWS], createdAt: timestamp, updatedAt: timestamp,
  };
}

export function staffSessionValid(tokenResult, nowMs = Date.now()) {
  const { admin2faSid, admin2faUntil } = tokenResult?.claims || {};
  return typeof admin2faSid === "string" && admin2faSid.length > 0 &&
    Number.isInteger(admin2faUntil) && nowMs < admin2faUntil * 1000;
}

export async function staffTwoStep(user, body, fetchImpl = fetch) {
  try {
    const token = await user.getIdToken();
    const response = await fetchImpl("/api/admin-2fa", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: { code: "NETWORK" } };
  }
}

const staffTimers = new WeakMap();

export async function ensureStaffSession(api, auth, user, {
  record, now = Date.now, go = url => location.replace(url), setTimer = setTimeout,
} = {}) {
  const token = await api.getIdTokenResult(user);
  const nowMs = now();
  async function expire() {
    if ("currentUser" in auth && auth.currentUser !== user) return;
    try { await api.signOut(auth); } catch { /* Still return to login. */ }
    go("./dashboard-login.html?message=staff-session");
  }

  // Dashboard event selection and bootstrap can both check the same session.
  clearTimeout(staffTimers.get(auth));
  if (!staffSessionValid(token, nowMs) ||
      (record !== undefined && (record?.admin2faSid !== token.claims.admin2faSid ||
        record?.admin2faUntil !== token.claims.admin2faUntil))) {
    await expire();
    return false;
  }
  staffTimers.set(auth, setTimer(expire, token.claims.admin2faUntil * 1000 - nowMs));
  return true;
}

export async function endStaffSession(user, fetchImpl = fetch, timeoutMs = 3000) {
  let timer;
  try {
    await Promise.race([
      staffTwoStep(user, { action: "end" }, fetchImpl),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function platformAdminRecord(api, db, uid) {
  if (!uid) return null;
  const snapshot = await api.getDoc(api.doc(db, "platformAdmins", uid));
  const record = snapshot.exists() ? snapshot.data() : null;
  return record?.enabled === true ? record : null;
}

export async function isPlatformAdmin(api, db, uid) {
  return Boolean(await platformAdminRecord(api, db, uid));
}

export function discoveryData(weddingId, wedding) {
  const keys = ["eventTitle", "coupleName", "brideName", "groomName", "eventCategory", "eventDateISO", "venueEn", "location", "status", "ownerUserId"];
  return { weddingId, ...Object.fromEntries(keys.filter((key) => wedding[key] !== undefined).map((key) => [key, wedding[key]])) };
}

export async function assignCustomer(api, db, weddingId, wedding, customer) {
  const batch = api.writeBatch(db);
  const timestamp = api.serverTimestamp();
  batch.set(api.doc(db, "customerDirectory", customer.userId), {
    userId: customer.userId, email: customer.email.trim().toLowerCase(), updatedAt: timestamp,
  }, { merge: true });
  batch.set(api.doc(db, "weddings", weddingId, "dashboardUsers", customer.userId), customerMembership(customer.userId, customer.email, timestamp));
  batch.set(api.doc(db, "users", customer.userId, "weddingAccess", weddingId), { ...discoveryData(weddingId, wedding), updatedAt: timestamp });
  await batch.commit();
}

export async function removeCustomer(api, db, weddingId, userId) {
  const batch = api.writeBatch(db);
  batch.delete(api.doc(db, "weddings", weddingId, "dashboardUsers", userId));
  batch.delete(api.doc(db, "users", userId, "weddingAccess", weddingId));
  await batch.commit();
}

export function grantIdFor(email, weddingId) {
  return `${encodeURIComponent(email.trim().toLowerCase())}~${encodeURIComponent(weddingId)}`;
}

export async function issueCustomerGrant(api, db, weddingId, email) {
  email = email.trim().toLowerCase();
  await api.setDoc(api.doc(db, "customerGrants", grantIdFor(email, weddingId)), {
    email, weddingId, role: "customer", updatedAt: api.serverTimestamp(),
  });
}

// Unverified accounts never claim email grants. Direct admin-created UID grants
// work immediately and do not depend on email verification.
export async function redeemCustomerGrants(api, db, user) {
  if (!user?.emailVerified || !user.email) return 0;
  const email = user.email.toLowerCase();
  const grants = await api.getDocs(api.query(api.collection(db, "customerGrants"), api.where("email", "==", email)));
  for (const grant of grants.docs) {
    const { weddingId } = grant.data();
    await api.runTransaction(db, async (transaction) => {
      const current = await transaction.get(grant.ref);
      if (!current.exists()) return;
      const timestamp = api.serverTimestamp();
      transaction.set(api.doc(db, "weddings", weddingId, "dashboardUsers", user.uid), {
        ...customerMembership(user.uid, email, timestamp), grantId: grant.id,
      });
      transaction.set(api.doc(db, "customerDirectory", user.uid), { userId: user.uid, email, updatedAt: timestamp });
      // Canonical event details are fetched only after the grant is redeemed.
      transaction.set(api.doc(db, "users", user.uid, "weddingAccess", weddingId), { weddingId, updatedAt: timestamp });
      transaction.delete(grant.ref);
    });
  }
  return grants.size;
}

// Called after invalidating the event, before deleting its parent document.
export async function removeEventCustomerGrants(api, db, weddingId) {
  while (true) {
    const rows = await api.getDocs(api.query(api.collection(db, "customerGrants"),
      api.where("weddingId", "==", weddingId), api.limit(400)));
    if (rows.empty) return;
    const batch = api.writeBatch(db);
    rows.docs.forEach(row => batch.delete(row.ref));
    await batch.commit();
  }
}
