import { FieldValue } from 'firebase-admin/firestore';
import { customerMembership, discoveryData, grantIdFor } from '../../account-access.js';
import { AdminError, BucketError, requireAdmin } from './admin-common.js';
import { isExpiredDemo } from './demo-rules.js';
import { createAdminMailer } from './admin-mail.js';

const MAX_TARGETS = 50;
const POOL = 5;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validEventId = (id) => typeof id === 'string' && id.length >= 1 && id.length <= 128 && !id.includes('/') && id !== '.' && id !== '..' && !/^__.*__$/.test(id);
const validBucketId = (id) => typeof id === 'string' && /^(?:b|demo)-[a-f0-9]{32}$/.test(id);

export async function lookupCustomer({ auth, db, token, email }) {
  await requireAdmin(auth, db, token);
  const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!EMAIL.test(normalized) || normalized.length > 254) throw new AdminError(400, 'INVALID_EMAIL', 'Enter a valid email address.');
  const user = await auth.getUserByEmail(normalized).catch((error) => { if (error.code === 'auth/user-not-found') return null; throw error; });
  if (!user) throw new AdminError(404, 'CUSTOMER_NOT_FOUND', 'No account uses this email address.');
  const [admin, directory] = await Promise.all([db.doc(`platformAdmins/${user.uid}`).get(), db.doc(`customerDirectory/${user.uid}`).get()]);
  return { uid: user.uid, email: user.email, disabled: user.disabled === true, isAdmin: admin.exists, inDirectory: directory.exists };
}

const fail = (target, code, error, retryable = false) => ({ ...target, ok: false, code, error, retryable });
const done = (target, status, extra = {}) => ({ ...target, ok: true, status, ...extra });

async function linkEvent(db, target, user) {
  const eventRef = db.doc(`weddings/${target.id}`);
  const memberRef = eventRef.collection('dashboardUsers').doc(user.uid);
  const cardRef = db.doc(`users/${user.uid}/weddingAccess/${target.id}`);
  return db.runTransaction(async (transaction) => {
    const [event, member] = await Promise.all([transaction.get(eventRef), transaction.get(memberRef)]);
    if (!event.exists) return fail(target, 'EVENT_NOT_FOUND', 'This event no longer exists.');
    const data = event.data();
    if (data.deleting === true) return fail(target, 'EVENT_DELETING', 'This event is being deleted.');
    if (isExpiredDemo(data, Date.now())) return fail(target, 'EVENT_EXPIRED', 'This demo has expired.');
    // Anything but a plain customer membership is stronger or differently scoped.
    if (data.ownerUserId === user.uid) return done(target, 'preserved', { role: 'owner' });
    if (member.exists && member.data().role !== 'customer') return done(target, 'preserved', { role: member.data().role ?? null });
    const stamp = FieldValue.serverTimestamp();
    // An existing customer membership is left as is: it may carry narrower settings.
    if (!member.exists) transaction.set(memberRef, customerMembership(user.uid, user.email, stamp));
    transaction.set(cardRef, { ...discoveryData(target.id, data), updatedAt: stamp });
    transaction.set(db.doc(`customerDirectory/${user.uid}`), { userId: user.uid, email: user.email, updatedAt: stamp }, { merge: true });
    return done(target, member.exists ? 'already_linked' : 'linked');
  });
}

async function unlinkEvent(db, target, user) {
  const eventRef = db.doc(`weddings/${target.id}`);
  const memberRef = eventRef.collection('dashboardUsers').doc(user.uid);
  return db.runTransaction(async (transaction) => {
    const [event, member] = await Promise.all([transaction.get(eventRef), transaction.get(memberRef)]);
    if (event.exists && event.data().ownerUserId === user.uid) return fail(target, 'PRESERVED_ROLE', 'The event owner cannot be unlinked here.');
    if (member.exists && member.data().role !== 'customer') return fail(target, 'PRESERVED_ROLE', 'This member has a specialized role, which is left unchanged.');
    transaction.delete(memberRef);
    transaction.delete(db.doc(`users/${user.uid}/weddingAccess/${target.id}`));
    // A pending email grant would otherwise link the customer again at next sign-in.
    transaction.delete(db.doc(`customerGrants/${grantIdFor(user.email, target.id)}`));
    return done(target, member.exists ? 'unlinked' : 'not_linked');
  });
}

const logMailFailure = () => console.error('OWNER_ADDED_MAIL_FAILED');

async function notifyOwners({ auth, db, env, makeMailer }, album, previous, user) {
  // The admin view hides the lock email, so the code setter may also receive the AWS alert.
  const staff = new Set((env.ADMIN_UIDS || '').split(/[,\s]+/));
  const candidates = [...previous].filter(uid => uid !== user.uid && album.owners.includes(uid) && !staff.has(uid));
  const admins = await Promise.all(candidates.map(uid => db.doc(`platformAdmins/${uid}`).get()));
  const ids = candidates.filter((uid, i) => !admins[i].exists || admins[i].data().enabled !== true);
  if (!ids.length) return;

  const send = makeMailer({
    region: 'eu-north-1', from: 'no-reply@qdsystems.ae',
    accessKeyId: env.ADMIN_SES_ACCESS_KEY_ID, secretAccessKey: env.ADMIN_SES_SECRET_ACCESS_KEY
  });
  const subject = 'A new owner was added to your album. تمت إضافة مالك جديد إلى ألبومك.';
  const text = `A new owner was added to your album ${album.name}. They can now see the photos. If you did not expect this, reply to this email or contact QD Events.

تمت إضافة مالك جديد إلى ألبومك ${album.name}. يمكنه الآن رؤية الصور. إذا لم تكن تتوقع ذلك، فرد على هذا البريد الإلكتروني أو تواصل مع QD Events.`;
  const seen = new Set([user.email]);
  for (let i = 0; i < ids.length; i += 100) {
    const { users } = await auth.getUsers(ids.slice(i, i + 100).map(uid => ({ uid })));
    await Promise.all(users.map(async ({ uid, email }) => {
      const to = email?.trim().toLowerCase();
      if (!to || !ids.includes(uid) || seen.has(to)) return;
      seen.add(to);
      try { await send({ to, subject, text }); } catch { logMailFailure(); }
    }));
  }
}

async function applyBucket(context, target, action, user) {
  const { db, bucketClient, env } = context;
  if (!bucketClient) return fail(target, 'BUCKET_API_UNCONFIGURED', 'The photo bucket service is not configured.', true);
  if (action === 'unlink') { await bucketClient.removeOwner(target.id, user.uid); return done(target, 'unlinked'); }
  // The idempotent POST can return the same view on a repeat link.
  let previous;
  if (env.ADMIN_SES_ACCESS_KEY_ID && env.ADMIN_SES_SECRET_ACCESS_KEY) {
    try {
      const { owners } = await bucketClient.getBucket(target.id);
      if (!owners.includes(user.uid)) previous = new Set(owners);
    } catch { logMailFailure(); }
  }
  const result = await bucketClient.addOwner(target.id, user.uid);
  if (previous?.size && result?.added !== false) {
    try {
      const album = Array.isArray(result?.owners) && result.name ? result : await bucketClient.getBucket(target.id);
      if (album.owners.includes(user.uid)) await notifyOwners(context, album, previous, user);
    } catch { logMailFailure(); }
  }
  // Only an aid for finding the uid, so it does not turn a successful link into a failure.
  const warning = await db.doc(`customerDirectory/${user.uid}`)
    .set({ userId: user.uid, email: user.email, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    .then(() => null, () => 'DIRECTORY_NOT_UPDATED');
  return done(target, 'linked', warning ? { warning } : {});
}

export async function manageCustomerAccess({ auth, db, token, action, userId, targets, bucketClient = null, budgetMs = 8000,
  env = process.env, makeMailer = createAdminMailer }) {
  await requireAdmin(auth, db, token);
  if (action !== 'link' && action !== 'unlink') throw new AdminError(400, 'INVALID_ACTION', 'Choose link or unlink.');
  if (!validEventId(userId)) throw new AdminError(400, 'INVALID_USER', 'Invalid customer.');
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_TARGETS) throw new AdminError(400, 'INVALID_TARGETS', `Choose between 1 and ${MAX_TARGETS} events.`);
  const unique = new Map();
  for (const item of targets) {
    const valid = item?.kind === 'event' ? validEventId(item.id) : item?.kind === 'bucket' && validBucketId(item.id);
    if (!valid) throw new AdminError(400, 'INVALID_TARGETS', 'One of the chosen events is not valid.');
    unique.set(`${item.kind}:${item.id}`, { kind: item.kind, id: item.id });
  }
  const identity = await auth.getUser(userId).catch((error) => { if (error.code === 'auth/user-not-found') return null; throw error; });
  if (!identity) throw new AdminError(404, 'CUSTOMER_NOT_FOUND', 'This account no longer exists.');
  if (!identity.email) throw new AdminError(409, 'CUSTOMER_NO_EMAIL', 'This account has no email address.');
  if ((await db.doc(`platformAdmins/${userId}`).get()).exists) throw new AdminError(409, 'TARGET_IS_ADMIN', 'Administrators already have access and cannot be linked as customers.');
  const user = { uid: userId, email: identity.email.trim().toLowerCase() };

  const list = [...unique.values()];
  const results = new Array(list.length);
  const startedAt = Date.now();
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const index = next++;
      const target = list[index];
      if (Date.now() - startedAt >= budgetMs) { results[index] = fail(target, 'NOT_ATTEMPTED', 'Not attempted. Retry this event.', true); continue; }
      try {
        if (target.kind === 'bucket') results[index] = await applyBucket({ auth, db, bucketClient, env, makeMailer }, target, action, user);
        else results[index] = await (action === 'link' ? linkEvent : unlinkEvent)(db, target, user);
      } catch (error) {
        results[index] = error instanceof BucketError
          ? fail(target, error.code, error.message, error.retryable)
          : fail(target, 'INTERNAL', 'This event could not be updated. Please retry.', true);
      }
    }
  };
  await Promise.all(Array.from({ length: POOL }, worker));
  const failed = results.filter((row) => !row.ok).length;
  return { ok: failed === 0, action, userId, succeeded: results.length - failed, failed, results };
}
