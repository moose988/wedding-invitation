import { doc, setDoc } from "firebase/firestore";

const sessions = new WeakMap();

export async function seedAdmin(env, uid, { until } = {}) {
  const claims = {
    admin2faSid: "sid-" + uid,
    admin2faUntil: until ?? Math.floor(Date.now() / 1000) + 8 * 3600,
  };
  await env.withSecurityRulesDisabled(context =>
    setDoc(doc(context.firestore(), "platformAdmins", uid), { enabled: true, ...claims }));
  if (!sessions.has(env)) sessions.set(env, new Map());
  sessions.get(env).set(uid, claims);
  return claims;
}

export function adminDb(env, uid, claims) {
  const token = claims ?? sessions.get(env)?.get(uid);
  if (!token) throw new Error("Call seedAdmin before adminDb for " + uid);
  return env.authenticatedContext(uid, token).firestore();
}
