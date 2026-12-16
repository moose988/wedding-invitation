import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { purgeSongFiles } from './files.mjs';
import { HttpError, LIMITS, LOCK, SONG_MAX_BYTES, assertPhotoHeader, checkCode, hashCode, lockoutMs, openCursor, sealCursor, signUnlockToken, validCode, verifyUnlockToken, cleanGuestName, hasJpegEnd, id3Skip, looksLikeMp3, songKey, songUploadKey, validEventId, cleanDetails, newBucketId, objectKeys, signGuestToken, validBucketId, validId, validUid, verifyGuestToken } from './lib.mjs';
import { BUCKET_SIZES_GB, DEFAULT_DEMO_EXPIRY_HOURS, DEMO_EXPIRY_HOURS, DEMO_SIZE_GB, bytesForGb, isAllowedSize, overdueInfo } from './sizes.mjs';
import { lockoutEmail, maskEmail, ownerAddedEmail, resetEmail, resetLink, validLinkBase } from './mail.mjs';
import { DEMO_SHARDS, SHARDS, lockHolders } from './store.mjs';

const reply = (statusCode, body, headers = {}) => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, body: body === undefined ? '' : JSON.stringify(body) });
const publicPhoto = p => ({ id: p.id, bucketId: p.bucketId, contributorId: p.contributorId, name: p.name, source: p.source, size: p.size, createdAt: p.createdAt, updatedAt: p.updatedAt, revision: p.revision });
const ownerPhoto = p => ({ ...publicPhoto(p), backupState: p.backupState, ...(p.restoredFromBackup ? { restoredFromBackup: true } : {}) });
const namesShown = m => m.showUploaderNames !== false; // missing means on, for buckets made before the flag
// With names off, a customer gets nothing that tells contributors apart: no name and no contributor id. Admins and the
// guest who took the photo always see both.
const photoFor = (a, meta) => (a.role === 'guest' ? publicPhoto : a.isAdmin || namesShown(meta) ? ownerPhoto : p => { const { name, contributorId, ...rest } = ownerPhoto(p); return rest; });
const deletedView = d => ({ deletedId: d.deletedId, photoId: d.id, name: d.name, contributorId: d.contributorId, actorUid: d.actorUid, actorRole: d.actorRole, deletedAt: d.deletedAt, size: d.size, createdAt: d.createdAt, backupState: d.backupState, restorable: !d.restoredAt, restoredAt: d.restoredAt ?? null, restoredBy: d.restoredBy ?? null, earlier: d.earlier || [] });
const available = (d, now) => d && !d.restoredAt && !d.purging && (d.purgeAt === undefined || d.purgeAt > now);
const undoable = (m, now) => m?.status === 'deleting' && !m.demo && m.deletionId && !m.purging && m.purgeAt > now;
const validTheme = value => ["olive", "garden", "memories", "twilight", "gender_reveal", "baby_shower"].includes(value);
const publicMeta = m => ({ theme: m.theme ?? "olive", cardShowsDetails: m.cardShowsDetails === true, guestShowsDetails: m.guestShowsDetails !== false, id: m.bucketId, name: m.name, date: m.date, location: m.location, showUploaderNames: namesShown(m), paused: Boolean(m.paused), demo: m.demo === true, expiresAt: m.expiresAt ?? null, createdAt: m.createdAt, updatedAt: m.updatedAt });
const PAUSED_MESSAGE = 'This photo collection is paused until the event. Please check back later.';
const uploadId = value => { if (!/^[a-f0-9]{32}$/.test(value || '')) throw new HttpError(400, 'Invalid upload.', 'INVALID_UPLOAD'); return value; };
const photoId = value => { if (!validId(value)) throw new HttpError(400, 'Invalid photo.', 'INVALID_PHOTO_ID'); return value; };
const noBucket = () => new HttpError(404, 'This collection is not available.', 'BUCKET_NOT_FOUND');
const pageArgs = query => {
  const limit = query.limit === undefined ? LIMITS.pageDefault : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.pageMax) throw new HttpError(400, `limit must be 1 to ${LIMITS.pageMax}.`, 'INVALID_LIMIT');
  if (query.cursor !== undefined && (typeof query.cursor !== 'string' || query.cursor.length > 1024)) throw new HttpError(400, 'Invalid page cursor.', 'INVALID_CURSOR');
  return { limit, cursor: query.cursor };
};
// Routes a main admin can still use while a bucket is frozen. Everyone else gets the friendly message.
const ADMIN_ROUTE = /^(?:GET |PUT \/size|DELETE |POST \/freeze|POST \/owners|DELETE \/owners\/[^/]+|GET \/phones|PUT \/phones\/limit|POST \/phones\/free|GET \/backups|POST \/backups\/redrive|GET \/deleted|POST \/deleted\/[^/]+\/restore)$/;
// While an album has a code, owners and admins need an unlock token for everything under these: photo lists, image and
// thumbnail URLs, owner deletes, deleted-photo lists and restores. Guests are never asked. Restore-all is the exception:
// an admin can always bring every deleted photo back, and it answers with counts only.
const LOCKED_ROUTE = /^\/(?:photos|deleted)(?:\/|$)/, RESTORE_ALL = '/deleted/restore-all', RESTORE_ALL_MS = 20 * 1000; // the API times out at 29 s
// Forgotten album code. A link lasts 30 minutes: long enough to find the email on another device, short enough that a
// mailbox read later (shared device, forwarded mail) rarely holds a live one. At most 3 links an hour per bucket. No time
// padding: only listed owners reach these routes, and they already see `locked` in the view. Alerts: one per kind per
// bucket an hour. The reset notice shows for 30 days.
const RESET = Object.freeze({ linkMs: 30 * 60 * 1000, sendsPerHour: 3, hourMs: 60 * 60 * 1000, noticeMs: 30 * 24 * 3600 * 1000, alertMs: 60 * 60 * 1000 });
const RESET_TOKEN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
// Only a hash is stored, domain separated and bound to the bucket, so a stored hash copied to another bucket is useless.
const resetHash = (bucketId, token) => createHash('sha256').update(`album-reset-v1:${bucketId}:${token}`).digest('hex');

export function createHandler({ store, files, purgePhotoFiles, verifyOwner, secret, adminUids = [], now = Date.now, mintPerBucket = 1200, mintPerIp = 1000, sendMail = null, forgotCode = {} }) {
  // Email reset and owner alerts are off unless switched on AND a mailer and a plain https link base are configured. Off
  // fails closed: the reset routes answer 503 RESET_DISABLED and no alert is sent.
  const mailOn = Boolean(forgotCode.enabled) && typeof sendMail === 'function' && validLinkBase(forgotCode.linkBase);
  if (forgotCode.enabled && !mailOn) console.error(JSON.stringify({ forgotCodeDisabled: true, reason: typeof sendMail === 'function' ? 'RESET_LINK_BASE must be a plain https URL' : 'no mailer' }));
  async function authenticate(headers) {
    const header = headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) throw new HttpError(401, 'Sign in again.', 'UNAUTHENTICATED');
    if (token.startsWith('g.')) {
      const claims = verifyGuestToken(secret, token, now());
      if (!claims) throw new HttpError(401, 'Reopen the photo link to continue.', 'UNAUTHENTICATED');
      return { role: 'guest', bucketId: claims.bucketId, contributorId: claims.contributorId };
    }
    let who;
    try { who = await verifyOwner(token); } catch { throw new HttpError(401, 'Sign in again.', 'UNAUTHENTICATED'); }
    // { uid, email } from the verified ID token. A plain uid is still accepted, with no email.
    const uid = typeof who === 'string' ? who : who?.uid, email = typeof who?.email === 'string' && who.email ? who.email.toLowerCase() : null;
    if (!uid || typeof uid !== 'string') throw new HttpError(401, 'Sign in again.', 'UNAUTHENTICATED');
    const listedAdmin = adminUids.includes(uid);
    if (who.demoCleanup === true) {
      if (!listedAdmin) throw new HttpError(401, 'Sign in again.', 'UNAUTHENTICATED');
      return { role: 'owner', uid, email, isAdmin: false, cleanup: true };
    }
    const { sid, until } = who.session || {};
    const isAdmin = listedAdmin && typeof sid === 'string' && sid.length > 0 && Number.isInteger(until) && now() < until * 1000;
    if (listedAdmin && !isAdmin) {
      throw new HttpError(401, 'Confirm the code from your email to continue.', 'TWO_STEP_REQUIRED');
    }
    return { role: 'owner', uid, email, isAdmin };
  }
  const expired = m => Boolean(m.demo) && m.expiresAt <= now();
  const adminOnly = () => new HttpError(403, 'Only the main admin can do this.', 'ADMIN_ONLY');
  const needAdmin = a => { if (a.role !== 'owner' || !a.isAdmin) throw adminOnly(); };
  const needHost = a => { if (a.role !== 'owner') throw new HttpError(403, 'Only the host can do this.', 'HOST_ONLY'); };
  const guestOnly = a => { if (a.role !== 'guest') throw new HttpError(403, 'Open the guest link on a guest device to upload.', 'GUEST_ONLY'); };
  const mayTouch = (a, photo) => { if (a.role === 'guest' && photo.contributorId !== a.contributorId) throw new HttpError(404, 'This photo is not available to you.', 'PHOTO_NOT_FOUND'); };
  const phoneRefused = kind => new HttpError(403, kind === 'freed' ? 'This phone can no longer add photos to this album. Please ask your host.' : 'This album has reached its phone limit. Please ask your host to make room.', kind === 'freed' ? 'PHONE_REMOVED' : 'PHONE_LIMIT_REACHED');
  async function checkPhone(bid, a) {
    const state = await store.claimSlot(bid, a.contributorId, now());
    if (state !== 'ok') throw phoneRefused(state);
  }
  const full = () => new HttpError(507, 'This event has reached its storage limit.', 'BUCKET_FULL');
  const paused = () => new HttpError(403, 'Your host has paused new photos. Try again after uploads resume.', 'UPLOADS_PAUSED');

  // Limit and usage come from the counter shards; the rest is META. Owner uids and the overdue flag are for admins only.
  const view = async (a, m, counters) => {
    const [c, lockedOutUntil, phones] = await Promise.all([counters || store.readCounters(m.bucketId), myLockout(a, m), a.isAdmin ? store.getPhones(m.bucketId) : null]);
    return {
      ...publicMeta(m), usedBytes: c.usedBytes, limitBytes: m.limitBytes, limitGb: m.limitGb, photoCount: c.photoCount, backupBytes: c.backupBytes, frozen: Boolean(m.frozen), showUploaderNames: namesShown(m), expired: expired(m), canFreeze: Boolean(a.isAdmin), canAdmin: Boolean(a.isAdmin),
      locked: Boolean(m.lock), lockedOutUntil, // the caller's own lockout only; never the hash, email, reset or anyone else's tries
      canUnlock: mayUseCode(a, m), // keypad, or "Locked by owner"
      ...(a.isAdmin ? { phoneLimit: phones.limit, phonesUsed: phones.used, owners: m.owners || [], createdBy: m.createdBy, status: m.status, ...(m.demo ? { overdue: false, overdueAt: null } : overdueInfo(m.date, now())) } : { resetNotice: noticeFor(a, m) }),
    };
  };
  // The bucket's own rules, applied after we know who is asking. Order matters: strangers learn nothing about its state.
  function assertUsable(meta, a, method, rest) {
    const adminDelete = a?.isAdmin && method === 'DELETE' && rest === '';
    if (!meta || meta.status === 'deleting') throw noBucket();
    if (expired(meta) && !adminDelete) throw new HttpError(410, 'This demo has expired.', 'BUCKET_EXPIRED');
    if (meta.frozen && !(a?.isAdmin && ADMIN_ROUTE.test(`${method} ${rest}`))) throw new HttpError(503, PAUSED_MESSAGE, 'BUCKET_FROZEN');
  }
  async function loadFor(a, id, method, rest) {
    if (a.role === 'guest' && a.bucketId !== id) throw new HttpError(401, 'Reopen the photo link to continue.', 'TOKEN_WRONG_BUCKET');
    const meta = await store.getMeta(id, { consistent: true });
    if (a.isAdmin && method === 'POST' && rest === '/undo-delete' && undoable(meta, now())) return meta;
    if (!meta || meta.status === 'deleting') throw noBucket();
    if (a.role === 'owner' && !a.isAdmin && !(meta.owners || []).includes(a.uid)) throw new HttpError(403, 'This account cannot manage this event.', 'NOT_AN_OWNER');
    assertUsable(meta, a, method, rest);
    return meta;
  }

  // HEAD plus a ranged read of the JPEG header. The 20 MB body never enters Lambda memory.
  async function inspect(key, options) {
    const head = await files.head(key);
    if (!head) return null;
    if (!head.size || head.size > options.maxBytes) throw new HttpError(400, 'The photo is empty or too large.', 'INVALID_PHOTO');
    for (const length of [LIMITS.headerProbeBytes, LIMITS.headerMaxBytes]) {
      const header = await files.readRange(key, Math.min(length, head.size));
      if (!header) return null;
      try { assertPhotoHeader(header, head.size, options); break; }
      catch (error) { if (length === LIMITS.headerMaxBytes || header.length >= head.size) throw error; }
    }
    const tail = await files.readTail(key, Math.min(LIMITS.tailBytes, head.size));
    if (!tail) return null;
    if (!hasJpegEnd(tail)) throw new HttpError(400, 'The photo did not upload completely. Please try again.', 'INVALID_PHOTO');
    return head.size;
  }

  // Permanent, through PhotoPurgeFunction: this role cannot delete versions. Failures are logged, not returned, because
  // the photo is already gone for everyone and the sweep repeats the purge from its tombstone.
  const purgeFiles = (bid, photo) => Promise.resolve().then(() => purgePhotoFiles(`${bid}/${photo.id}.${photo.uploadId}`)).catch(error => console.error(JSON.stringify({ photoPurgeRetrying: photo.id, error: error.name, message: error.message })));

  async function deletePhoto(a, meta, pid) {
    const bid = meta.bucketId;
    for (let attempt = 0; attempt < 4; attempt++) {
      const photo = await store.getPhoto(bid, pid);
      if (!photo) return;
      mayTouch(a, photo);
      try {
        if (a.role === 'guest') { await store.purgePhoto({ bucketId: bid, shards: meta.shards, photo, stamp: now() }); await purgeFiles(bid, photo); return; }
        const before = await store.getDeleted(bid, `${pid}.${photo.uploadId}`);
        const earlier = before ? [...(before.earlier || []), { actorUid: before.actorUid, deletedAt: before.deletedAt, restoredAt: before.restoredAt ?? null, restoredBy: before.restoredBy ?? null }].slice(-20) : [];
        await store.hidePhoto({ bucketId: bid, shards: meta.shards, photo, actor: a, stamp: now(), earlier });
        return;
      } catch (error) { if (error.reason !== 'item') throw error; } // changed under us, for example its backup just finished: look again
    }
    throw new HttpError(409, 'This photo changed. Reload and try again.', 'REVISION_CONFLICT');
  }

  async function restorePhoto(a, meta, deletedId, generation) {
    const bid = meta.bucketId;
    let d = await store.getDeleted(bid, deletedId);
    if (!available(d, now()) || (generation && d.deletionId !== generation)) throw new HttpError(404, 'Photo not found.', 'PHOTO_NOT_FOUND');
    if (await store.getPhoto(bid, d.id)) throw new HttpError(409, 'A newer photo is in its place. Delete that one first.', 'PHOTO_EXISTS');
    if (d.purgeAt === undefined) d = await store.migrateDeleted(bid, d, now());
    // Older deployments hid backed up originals with a delete marker.
    const original = d.legacy && await files.head(d.imageKey);
    const fallback = d.legacy && !original;
    if (fallback || (original && original.size !== d.size && original.size === d.backupSize)) {
      if (!d.backupKey) throw new HttpError(409, 'Backup not ready.', 'BACKUP_NOT_READY');
      d = { ...d, size: d.backupSize, bytes: d.backupSize + (d.thumbSize || 0), restoredFromBackup: true };
    }
    if ((await store.readCounters(bid, { consistent: true })).freeBytes < d.bytes) throw full();
    if (!available(d, now())) throw new HttpError(404, 'Photo not found.', 'PHOTO_NOT_FOUND');
    if (fallback && !await files.restoreFromBackup(d.backupKey, d.imageKey)) throw new HttpError(410, 'The backup copy of this photo is gone.', 'BACKUP_MISSING');
    const stamp = now();
    try { await store.restorePhoto({ bucketId: bid, shards: meta.shards, deleted: d, actor: a, stamp }); }
    catch (error) {
      if (!error.conflict) throw error;
      if (error.reason === 'full') throw full();
      throw new HttpError(409, 'This photo changed. Reload and try again.', 'REVISION_CONFLICT');
    }
    return ownerPhoto({ ...d, revision: d.revision + 1, updatedAt: stamp });
  }

  async function commit(a, meta, pid, body) {
    guestOnly(a); const id = uploadId(body.uploadId), bid = meta.bucketId;
    const same = p => { if (p?.uploadId !== id) return false; mayTouch(a, p); return true; };
    const existing = await store.getPhoto(bid, pid);
    if (existing) {
      mayTouch(a, existing);
      if (same(existing)) return publicPhoto(existing);
      if (!Number.isInteger(body.expectedRevision)) throw new HttpError(409, 'This photo already exists.', 'PHOTO_EXISTS');
      if (existing.revision !== body.expectedRevision) throw new HttpError(409, 'This photo changed in another tab. Reopen it before saving.', 'REVISION_CONFLICT');
    } else if (meta.paused) throw paused();
    if (await store.getDeleted(bid, pid + '.' + id)) throw new HttpError(409, 'Upload already used.', 'PHOTO_EXISTS');
    await checkPhone(bid, a);
    const sourceImage = objectKeys.incomingImage(bid, pid, id), sourceThumb = objectKeys.incomingThumb(bid, pid, id);
    const lost = async () => { const winner = await store.getPhoto(bid, pid); if (same(winner)) return publicPhoto(winner); throw new HttpError(400, 'The upload did not finish. Please retry.', 'UPLOAD_INCOMPLETE'); };
    const [size, thumbSize] = await Promise.all([inspect(sourceImage, { maxBytes: LIMITS.fileBytes, maxEdge: LIMITS.edge }), inspect(sourceThumb, { maxBytes: LIMITS.thumbBytes, maxEdge: 640 })]);
    if (!size || !thumbSize) return lost();
    const bytes = size + thumbSize, delta = bytes - (existing?.bytes || 0);
    if (delta > 0 && (await store.readCounters(bid)).freeBytes < delta) throw full();
    const imageKey = objectKeys.image(bid, pid, id), thumbKey = objectKeys.thumb(bid, pid, id);
    if (!await files.copy(sourceImage, imageKey) || !await files.copy(sourceThumb, thumbKey)) return lost(); // a parallel retry finished first
    let previous = existing || null, photo;
    const given = cleanGuestName(body.name);
    if (given) await store.setContributorName(bid, a.contributorId, given, now());
    const uploader = given ?? previous?.name ?? (await store.getContributorName(bid, a.contributorId)) ?? '';
    for (let attempt = 0; ; attempt++) {
      const stamp = now();
      photo = { id: pid, bucketId: bid, contributorId: a.contributorId, name: uploader, source: 'guest', size, thumbSize, bytes, imageKey, thumbKey, uploadId: id, backupState: 'pending', createdAt: previous?.createdAt || stamp, updatedAt: previous ? stamp : undefined, revision: (previous?.revision || 0) + 1 };
      try { await store.commitPhoto({ bucketId: bid, shards: meta.shards, photo, previous, stamp, slotCheck: true }); break; }
      catch (error) {
        if (!error.conflict) throw error; // busy: the client's retry overwrites the copies with the same bytes
        const winner = await store.getPhoto(bid, pid); if (same(winner)) return publicPhoto(winner);
        const freed = error.reason === 'item' && (await store.getSlot(bid, a.contributorId))?.state === 'freed';
        // Same revision, so only the old photo's backup finished meanwhile: replace it again with its fresh record.
        if (!freed && error.reason === 'item' && previous && winner?.uploadId === previous.uploadId && winner.revision === previous.revision && attempt < 3) { previous = winner; continue; }
        // These copies are now orphans, unless a parallel retry of this same upload is about to commit the exact keys.
        // A tombstone lets the sweep remove them after its grace period, and the sweep refuses if a photo owns them by then.
        if (error.reason !== 'gone') await store.addTombstone(bid, { id: pid, uploadId: id }, now()).catch(tombError => console.error(JSON.stringify({ orphanTombstoneFailed: pid, error: tombError.name })));
        if (freed) throw phoneRefused('freed');
        throwRefused(error);
      }
    }
    await files.remove([sourceImage, sourceThumb])
      .catch(error => console.error(JSON.stringify({ removeIncomingFailed: true, code: error.cause?.name || error.code || error.name })));
    if (previous) await purgeFiles(bid, previous); // a guest replacing a photo purges the old one, same as deleting it
    return publicPhoto(photo);
  }
  function throwRefused(error) {
    if (error.reason === 'full') throw full();
    if (error.reason === 'paused') throw paused();
    if (error.reason === 'item') throw new HttpError(409, 'This photo changed. Please retry.', 'REVISION_CONFLICT');
    if (error.reason === 'gone') throw noBucket();
    throw new HttpError(409, 'This photo collection is closed.', 'BUCKET_CLOSED');
  }

  async function createBucket(a, body) {
    needAdmin(a);
    const details = cleanDetails(body), demo = body.demo === true, stamp = now();
    if (body.demo !== undefined && typeof body.demo !== 'boolean') throw new HttpError(400, 'demo must be true or false.', 'INVALID_REQUEST');
    if (demo ? body.gb !== undefined && body.gb !== DEMO_SIZE_GB : !isAllowedSize(body.gb)) throw new HttpError(400, demo ? `Demo buckets are fixed at ${DEMO_SIZE_GB} GB.` : `Choose a size from ${BUCKET_SIZES_GB.join(', ')} GB.`, 'INVALID_SIZE');
    if (body.expiresInHours !== undefined && (!demo || !DEMO_EXPIRY_HOURS.includes(body.expiresInHours))) throw new HttpError(400, demo ? `Choose a demo lifetime from ${DEMO_EXPIRY_HOURS.join(', ')} hours.` : 'Only demo buckets expire.', 'INVALID_EXPIRY');
    if (body.theme !== undefined && !validTheme(body.theme)) throw new HttpError(400, "Invalid theme.", "INVALID_REQUEST");
    if (body.showUploaderNames !== undefined && typeof body.showUploaderNames !== 'boolean') throw new HttpError(400, 'showUploaderNames must be true or false.', 'INVALID_REQUEST');
    if (body.cardShowsDetails !== undefined && typeof body.cardShowsDetails !== 'boolean') throw new HttpError(400, 'cardShowsDetails must be true or false.', 'INVALID_REQUEST');
    if (body.guestShowsDetails !== undefined && typeof body.guestShowsDetails !== 'boolean') throw new HttpError(400, 'guestShowsDetails must be true or false.', 'INVALID_REQUEST');
    if (body.owners !== undefined && !Array.isArray(body.owners)) throw new HttpError(400, 'owners must be a list of account ids.', 'INVALID_OWNER');
    const owners = [...new Set(body.owners || [])];
    if (owners.length > LIMITS.maxOwners || !owners.every(validUid)) throw new HttpError(400, 'owners must be a list of account ids.', 'INVALID_OWNER');
    const gb = demo ? DEMO_SIZE_GB : body.gb;
    const meta = { bucketId: newBucketId(demo), ...details, theme: body.theme ?? "olive", cardShowsDetails: body.cardShowsDetails === true, guestShowsDetails: body.guestShowsDetails !== false, owners, createdBy: a.uid, demo, ...(demo ? { expiresAt: stamp + (body.expiresInHours ?? DEFAULT_DEMO_EXPIRY_HOURS) * 3600000 } : {}), showUploaderNames: body.showUploaderNames !== false, limitGb: gb, limitBytes: bytesForGb(gb), shards: demo ? DEMO_SHARDS : SHARDS, status: 'active', paused: false, frozen: false, createdAt: stamp, updatedAt: stamp };
    await store.createBucket(meta);
    return reply(201, await view(a, meta, { usedBytes: 0, photoCount: 0, backupBytes: 0 }));
  }

  async function listBuckets(a, query) {
    if (a.cleanup && !validUid(query.uid)) throw adminOnly();
    if (!a.cleanup && query.uid !== undefined && (!a.isAdmin || !validUid(query.uid))) throw new HttpError(a.isAdmin ? 400 : 403, 'Only the main admin can list another account.', a.isAdmin ? 'INVALID_OWNER' : 'ADMIN_ONLY');
    const page = pageArgs(query);
    const { ids, nextCursor } = await store.listBuckets({ uid: query.uid ?? (a.isAdmin ? null : a.uid), limit: Math.min(page.limit, 50), cursor: page.cursor });
    const rows = await store.getMetas(ids);
    if (a.cleanup) {
      const items = rows.filter(m => m.status !== 'deleting' && m.owners?.includes(query.uid))
        .map(m => ({ id: m.bucketId, demo: m.demo === true, expiresAt: m.expiresAt }));
      return reply(200, { items, nextCursor });
    }
    const metas = rows.filter(m => m.status !== 'deleting' && (a.isAdmin || (!expired(m) && (m.owners || []).includes(a.uid))));
    return reply(200, { items: await Promise.all(metas.map(m => view(a, m))), nextCursor });
  }

  // ---------- album lock ----------
  const notLocked = () => new HttpError(409, 'This album has no code.', 'NOT_LOCKED');
  const lockChanged = () => new HttpError(409, 'The album code just changed. Try again.', 'LOCK_CHANGED');
  const ownerOnly = () => new HttpError(403, 'Only the album owner can use its code.', 'OWNER_ONLY');
  const lockedOut = until => { const seconds = Math.max(1, Math.ceil((until - now()) / 1000)); return Object.assign(new HttpError(429, 'Too many wrong codes. Try again later.', 'ALBUM_LOCKED_OUT', String(seconds)), { extra: { retryAfter: seconds, lockedOutUntil: until } }); };
  const tryRules = () => ({ now: now(), maxTries: LOCK.maxTries, lockoutFor: lockoutMs, daily: LOCK.dailyFailures, shared: LOCK.sharedFailures, dayMs: LOCK.dayMs, freshMs: LOCK.freshMs });
  const unlockFor = (a, bid, lock) => signUnlockToken(secret, { bucketId: bid, uid: a.uid, version: lock.version, hash: lock.hash }, now());
  // A token only opens the album while its account may still use the code: one issued before the owner was removed
  // stays dead after they are added back.
  const unlocked = (a, meta, headers) => mayUseCode(a, meta) && verifyUnlockToken(secret, headers['x-album-unlock'], { bucketId: meta.bucketId, uid: a.uid, version: meta.lock.version, hash: meta.lock.hash }, now());
  // Who may use a code: owners listed when it was set (lock.owners; its setter alone for a lock older than that map),
  // never platform admins, and only while still listed. With no code yet, any listed owner who is not an admin may set one.
  const listed = (a, m) => a.role === 'owner' && !a.isAdmin && (m.owners || []).includes(a.uid);
  function mayUseCode(a, m) { return listed(a, m) && (!m.lock || lockHolders(m.lock)[a.uid] !== undefined); }
  // Only the caller's own counters, and the bucket's ceiling unless they set the code. The ceiling counts wrong codes and
  // is never reset by a success, so it says nothing about anyone unlocking.
  async function myLockout(a, m) {
    if (!m.lock || !mayUseCode(a, m)) return null;
    const t = now(), capped = a.uid !== m.lock.setBy, { tries, budget, ceiling } = await store.getLockState(m.bucketId, a.uid, { ceiling: capped });
    const full = (item, max) => { const live = (item?.spent || []).filter(e => Number(e.slice(0, 13)) > t - LOCK.dayMs).sort(); return live.length >= max ? Number(live[0].slice(0, 13)) + LOCK.dayMs : 0; };
    const until = Math.max(tries?.lockedUntil || 0, full(budget, LOCK.dailyFailures), capped ? full(ceiling, LOCK.sharedFailures) : 0);
    return until > t ? until : null;
  }
  // Spends one of the caller's tries, then checks the code against the hash that try was spent on. Returns the spent try
  // (lock, entry) when right, so it can be given back.
  async function proveCode(a, meta, code) {
    const bid = meta.bucketId; let spent;
    try { spent = await store.spendLockTry(bid, a.uid, tryRules()); }
    catch (error) {
      if (error.reason === 'unlocked') throw notLocked();
      if (error.reason === 'notEligible') throw ownerOnly();
      if (error.reason === 'lockedOut') throw lockedOut(error.lockedUntil);
      throw error;
    }
    if (await checkCode(code, spent.lock.hash)) return spent;
    if (spent.lockedUntil) {
      let events;
      try { events = await store.recordLockout(bid, a.uid, spent); }
      catch (error) {
        // The lockout is already committed even if its event could not be written.
        if (!error.busy) throw error;
      }
      if (events) {
        const day = now() - LOCK.dayMs, count = events.filter(e => e.type === 'lockout' && e.at > day).length;
        await alertOwner({ ...meta, lock: spent.lock }, 'lockout', count);
      }
      throw lockedOut(spent.lockedUntil);
    }
    throw Object.assign(new HttpError(403, 'That code is not right.', 'WRONG_CODE'), { extra: { triesLeft: spent.triesLeft } });
  }
  // A write that failed its condition may still have been ours (an ambiguous answer retried): read again, and if exactly
  // the state we wrote is there, that is success. Otherwise the code changed under us: the caller knew the old code, so
  // their try is given back either way.
  async function lockWrite(a, bid, spent, write, done) {
    try { await write(); }
    catch (error) {
      if (!error.conflict) throw error;
      const current = (await store.getMeta(bid, { consistent: true }))?.lock;
      if (!done(current)) { await store.clearLockTry(bid, a.uid, spent); throw lockChanged(); }
    }
    await store.clearLockTry(bid, a.uid, spent);
  }
  async function lockRoute(a, meta, action, body) {
    needHost(a);
    const bid = meta.bucketId;
    // Refused before any try is spent: admins always, and owners added after the code was set.
    if (a.isAdmin || (action !== '' && meta.lock && !mayUseCode(a, meta))) throw ownerOnly();
    if (!validCode(body.code) || (action === 'change' && !validCode(body.newCode))) throw new HttpError(400, 'The album code is 4 digits.', 'INVALID_CODE');
    if (action === '') {
      if (!a.email) throw new HttpError(400, 'This account has no email address, so a forgotten code could not be reset.', 'NO_EMAIL');
      const hash = await hashCode(body.code);
      // The owners who may use the code are the ones listed now, admins left out. Set only lands if no owner was added or
      // removed since that list was read (ownersRev), so it is exact; on a change, read again.
      for (let attempt = 0, m = meta; attempt < 3; attempt++, m = await store.getMeta(bid, { consistent: true })) {
        if (!m || m.status === 'deleting') throw noBucket();
        if (m.lock) throw new HttpError(409, 'This album already has a code.', 'ALREADY_LOCKED');
        if (!listed(a, m)) throw ownerOnly();
        // The version starts at the time it is set; tokens are also bound to the hash's random salt.
        const stamp = now(), owners = Object.fromEntries((m.owners || []).filter(uid => !adminUids.includes(uid)).map(uid => [uid, stamp]));
        const lock = { hash, version: stamp, email: a.email, setBy: a.uid, setAt: stamp, owners, events: [], eventSeq: 0 };
        try { await store.setLock(bid, lock, m.ownersRev); return { locked: true, ...unlockFor(a, bid, lock) }; }
        catch (error) { if (!error.conflict) throw error; }
      }
      throw new HttpError(409, 'This changed in the meantime. Please reload and try again.', 'CONFLICT');
    }
    const spent = await proveCode(a, meta, body.code), { lock } = spent;
    if (action === 'unlock') { await store.clearLockTry(bid, a.uid, spent); return unlockFor(a, bid, lock); }
    if (action === 'change') {
      const next = { version: lock.version + 1, hash: await hashCode(body.newCode) };
      await lockWrite(a, bid, spent, () => store.changeLock(bid, lock, a.uid, next.hash), current => current?.version === next.version && current.hash === next.hash);
      return { locked: true, ...unlockFor(a, bid, next) };
    }
    await lockWrite(a, bid, spent, () => store.removeLock(bid, lock, a.uid), current => !current);
    return { locked: false };
  }

  // ---------- forgotten code: reset by email link, notice, alerts ----------
  const resetDisabled = () => new HttpError(503, 'Resetting a forgotten code by email is not available yet. Contact QD Events.', 'RESET_DISABLED');
  const linkInvalid = () => new HttpError(400, 'This reset link is no longer valid. Ask for a new one.', 'RESET_LINK_INVALID');
  const badRequest = () => new HttpError(400, 'Invalid request.', 'INVALID_REQUEST');
  // A link is good only for this bucket, for the code's current version, unused and unexpired. The hash is always
  // computed and compared in constant time, whatever is stored.
  function resetValid(lock, bid, token) {
    if (typeof token !== 'string' || !RESET_TOKEN.test(token)) return false;
    const given = Buffer.from(resetHash(bid, token), 'hex'), r = lock?.reset;
    const stored = typeof r?.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(r.tokenHash) ? Buffer.from(r.tokenHash, 'hex') : Buffer.alloc(32);
    return timingSafeEqual(given, stored) && Boolean(r?.tokenHash) && r.v === lock.version && Number.isFinite(r.expiresAt) && r.expiresAt > now();
  }
  // The reset notice, for listed owners who are not admins and have not seen it, for 30 days.
  function noticeFor(a, m) {
    const n = m?.resetNotice;
    if (!listed(a, m) || !n || !Number.isFinite(n.at) || n.at <= now() - RESET.noticeMs || n.seen?.[a.uid] !== undefined) return null;
    return { at: n.at, by: n.by === 'support' ? 'support' : 'email' };
  }
  // Who will hold the new code: the bucket's owners now, admins left out. Only the caller's and the setter's addresses
  // are known here (ID token, lock.email); both are masked. Nobody else's account id or address is ever returned.
  function ownersPreview(a, m) {
    const holders = lockHolders(m.lock), rank = o => (o.you ? 0 : o.setCode ? 1 : o.hadCode ? 2 : 3);
    return (m.owners || []).filter(uid => !adminUids.includes(uid))
      .map(uid => ({ you: uid === a.uid, setCode: uid === m.lock.setBy, hadCode: holders[uid] !== undefined, email: uid === a.uid ? maskEmail(a.email) : uid === m.lock.setBy ? maskEmail(m.lock.email) : null }))
      .sort((x, y) => rank(x) - rank(y));
  }
  // Owner alerts go to lock.email. Throttled per kind and bucket; a failure is logged with no address and never changes
  // the answer of the request that caused it.
  async function alertOwner(m, kind, count) {
    if (!mailOn || !m.lock?.email) return;
    try {
      if (!await store.claimLockAlert(m.bucketId, kind, now(), RESET.alertMs)) return;
      await sendMail({ to: m.lock.email, ...(kind === 'lockout' ? lockoutEmail({ count }) : ownerAddedEmail()) });
    } catch (error) { console.error(JSON.stringify({ albumLockMailFailed: true, kind, bucketId: m.bucketId, error: error?.name || 'Error' })); }
  }
  async function requestReset(meta) {
    const bid = meta.bucketId;
    const token = randomBytes(32).toString('base64url'), tokenHash = resetHash(bid, token);
    let m = meta;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!m || m.status === 'deleting') throw noBucket();
      const lock = m.lock;
      if (!lock) return { sentTo: null, expiresInMinutes: RESET.linkMs / 60000 }; // same shape as a sent link
      const t = now(), sends = (lock.reset?.sends || []).filter(x => x > t - RESET.hourMs).sort((x, y) => x - y);
      if (sends.length >= RESET.sendsPerHour) {
        const seconds = Math.max(1, Math.ceil((sends[0] + RESET.hourMs - t) / 1000));
        throw Object.assign(new HttpError(429, 'A reset link was sent several times in the last hour. Check your email, or try again later.', 'RESET_RATE_LIMITED', String(seconds)), { extra: { retryAfter: seconds } });
      }
      // The link this one replaces, if it still works: put back if our mail fails, so a failed send never kills it.
      const old = lock.reset, previous = old?.tokenHash && old.v === lock.version && old.expiresAt > t ? { tokenHash: old.tokenHash, expiresAt: old.expiresAt } : null;
      const reset = { tokenHash, expiresAt: t + RESET.linkMs, sentAt: t, v: lock.version, sends: [...sends, t], rev: (old?.rev || 0) + 1 };
      try { await store.requestLockReset(bid, { version: lock.version, prevRev: old?.rev, reset }); }
      catch (error) {
        if (!error.conflict) throw error;
        m = await store.getMeta(bid, { consistent: true });
        if (m?.lock?.reset?.tokenHash !== tokenHash) continue; // someone else's write: count again. Ours landed: go on.
      }
      const to = m.lock.email;
      try { await sendMail({ to, ...resetEmail({ link: resetLink(forgotCode.linkBase, bid, token) }) }); }
      catch (error) {
        console.error(JSON.stringify({ albumLockMailFailed: true, kind: 'reset', bucketId: bid, error: error?.name || 'Error' }));
        await store.dropLockResetToken(bid, tokenHash, previous); // only if ours is still the stored link
      }
      return { sentTo: maskEmail(to), expiresInMinutes: RESET.linkMs / 60000 };
    }
    throw Object.assign(new Error('reset request retries exhausted'), { busy: true });
  }
  async function confirmReset(a, meta, body) {
    const bid = meta.bucketId;
    if (!validCode(body.newCode)) throw new HttpError(400, 'The album code is 4 digits.', 'INVALID_CODE');
    if (!Number.isInteger(body.ownersVersion) || body.ownersVersion < 0) throw badRequest();
    if (!a.email) throw new HttpError(400, 'This account has no email address, so a forgotten code could not be reset.', 'NO_EMAIL');
    if (!resetValid(meta.lock, bid, body.token)) throw linkInvalid(); // before the scrypt work
    const hash = await hashCode(body.newCode), tokenHash = resetHash(bid, body.token);
    for (let attempt = 0, m = meta; attempt < 4; attempt++, m = await store.getMeta(bid, { consistent: true })) {
      if (!m || m.status === 'deleting') throw noBucket();
      if (!listed(a, m)) throw new HttpError(403, 'This account cannot manage this event.', 'NOT_AN_OWNER');
      if (!resetValid(m.lock, bid, body.token)) {
        if (m.lock?.hash === hash) return { locked: true, ...unlockFor(a, bid, m.lock) }; // our write landed, its answer was lost
        throw linkInvalid();
      }
      if ((m.ownersRev ?? 0) !== body.ownersVersion) throw new HttpError(409, 'The owners of this event changed. Check who will get the new code and try again.', 'OWNERS_CHANGED');
      const t = now(), owners = Object.fromEntries((m.owners || []).filter(uid => !adminUids.includes(uid)).map(uid => [uid, t]));
      const next = { hash, version: m.lock.version + 1, owners, setBy: a.uid, setAt: t, email: a.email };
      try {
        await store.resetLock(bid, { lock: m.lock, tokenHash, ownersRev: m.ownersRev, next, event: { type: 'reset-by-email', uid: a.uid, at: t }, notice: { at: t, by: 'email', seen: { [a.uid]: t } }, uid: a.uid });
        return { locked: true, ...unlockFor(a, bid, next) };
      } catch (error) { if (!error.conflict) throw error; } // read again: used, changed, owners moved, or an event landed
    }
    throw new HttpError(409, 'This changed in the meantime. Please reload and try again.', 'CONFLICT');
  }
  async function resetRoute(a, meta, action, body) {
    needHost(a);
    if (a.isAdmin) throw ownerOnly(); // admins never request, see or use a reset link
    if (!mailOn) throw resetDisabled();
    if (action === 'reset-request') return requestReset(meta);
    if (action === 'reset') return confirmReset(a, meta, body);
    if (!resetValid(meta.lock, meta.bucketId, body.token)) throw linkInvalid();
    return { expiresAt: meta.lock.reset.expiresAt, ownersVersion: meta.ownersRev ?? 0, owners: ownersPreview(a, meta) };
  }

  async function deleteBucket(a, meta, query) {
    const bid = meta.bucketId;
    if (query.confirm !== bid) throw new HttpError(400, 'Confirm by passing the bucket id as confirm.', 'CONFIRM_REQUIRED');
    await store.markDeleting(bid, meta, { stamp: now(), by: a.uid, queue: true });
    return reply(202, { id: bid, status: 'deleting' });
  }

  async function route(method, rest, query, body, a, meta, headers = {}) {
    const bid = meta.bucketId; let m;
    if (method === 'POST' && rest === '/undo-delete') {
      needAdmin(a);
      if (!undoable(meta, now())) throw noBucket();
      await store.undoDelete(bid, meta, now());
      return reply(204);
    }
    // Blind admin operations bypass the photo gates, but still pass the freeze check in loadFor.
    if (method === 'GET' && rest === '/deleted/count') {
      needAdmin(a);
      const started = now();
      let deleted = 0, restorable = 0, cursor;
      do {
        const page = await store.deletedCounts(bid, cursor, now());
        deleted += page.deleted;
        restorable += page.restorable;
        cursor = page.nextCursor;
      } while (cursor && now() - started < RESTORE_ALL_MS);
      return reply(200, { deleted, restorable, ...(cursor ? { partial: true } : {}) });
    }
    if (method === 'PUT' && rest === '/phones/limit') {
      needAdmin(a);
      const { limit } = body;
      if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
        throw new HttpError(400, 'Choose a number from 1 to 500, or no limit.', 'INVALID_REQUEST');
      }
      await store.setPhoneLimit(bid, limit);
      return reply(200, await store.getPhones(bid));
    }
    if ((method === 'GET' && rest === '/phones') || (method === 'POST' && rest === '/phones/free')) {
      needAdmin(a);
      if (method === 'POST') {
        const { slotId } = body;
        if (typeof slotId !== 'string' || slotId.length !== 36 || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(slotId)) {
          throw new HttpError(400, 'Choose a phone from the list.', 'INVALID_REQUEST');
        }
        if (await store.freeSlot(bid, slotId, now()) === 'missing') throw new HttpError(404, 'This phone is no longer on the list.', 'SLOT_NOT_FOUND');
      }
      const [phones, slots] = await Promise.all([store.getPhones(bid), store.listSlots(bid)]);
      return reply(200, { ...phones, slots });
    }
    // Staff can restore in bulk, but only sales demos allow individual photo access.
    if (a.role === 'owner' && a.isAdmin && meta.demo !== true &&
        (LOCKED_ROUTE.test(rest) || rest === '/uploads') && rest !== RESTORE_ALL) {
      throw new HttpError(403, 'QD staff cannot open customer photos.', 'STAFF_NO_PHOTOS');
    }
    if (a.role === 'owner' && meta.lock && LOCKED_ROUTE.test(rest) && rest !== RESTORE_ALL && !unlocked(a, meta, headers)) throw new HttpError(423, 'This album is locked. Enter the album code to continue.', 'ALBUM_LOCKED');
    if (method === 'POST' && (m = rest.match(/^\/lock\/(reset-request|reset-preview|reset)$/))) return reply(m[1] === 'reset-request' ? 202 : 200, await resetRoute(a, meta, m[1], body));
    if (method === 'POST' && rest === '/lock/notice/ack') {
      needHost(a);
      if (a.isAdmin) throw ownerOnly();
      if (!Number.isInteger(body.at)) throw badRequest();
      // Only the notice the account saw: a newer one stays until it is seen too.
      if (meta.resetNotice?.at === body.at) await store.ackResetNotice(bid, a.uid, body.at, now());
      return reply(200, { resetNotice: noticeFor(a, await store.getMeta(bid, { consistent: true })) });
    }
    if (method === 'POST' && (m = rest.match(/^\/lock(?:\/(change|remove|unlock))?$/))) return reply(200, await lockRoute(a, meta, m[1] || '', body));
    if (method === 'GET' && rest === '') { needHost(a); return reply(200, await view(a, meta)); }
    if (method === 'PATCH' && rest === '') {
      needHost(a);
      const extra = {};
      if (body.theme !== undefined) { needAdmin(a); if (!validTheme(body.theme)) throw new HttpError(400, "Invalid theme.", "INVALID_REQUEST"); extra.theme = body.theme; }
      if (body.showUploaderNames !== undefined) {
        needAdmin(a); // customers cannot reveal or hide who took which photo
        if (typeof body.showUploaderNames !== 'boolean') throw new HttpError(400, 'showUploaderNames must be true or false.', 'INVALID_REQUEST');
        extra.showUploaderNames = body.showUploaderNames;
      }
      // Off by default: the printed card stands at the venue. Like the theme, only admins choose.
      if (body.cardShowsDetails !== undefined) {
        needAdmin(a);
        if (typeof body.cardShowsDetails !== 'boolean') throw new HttpError(400, 'cardShowsDetails must be true or false.', 'INVALID_REQUEST');
        extra.cardShowsDetails = body.cardShowsDetails;
      }
      // On by default (missing means on, for older buckets): the date and place under the title on the guest page.
      if (body.guestShowsDetails !== undefined) {
        needAdmin(a);
        if (typeof body.guestShowsDetails !== 'boolean') throw new HttpError(400, 'guestShowsDetails must be true or false.', 'INVALID_REQUEST');
        extra.guestShowsDetails = body.guestShowsDetails;
      }
      // The event date drives the "past 48 hours" overdue flag, so only admins may move it after creation.
      if (body.date !== undefined && body.date !== meta.date && !a.isAdmin) throw new HttpError(403, 'Only an admin can change the event date. Contact QD Systems if it needs to change.', 'ADMIN_ONLY');
      return reply(200, await view(a, await store.updateMeta(bid, { ...cleanDetails({ ...meta, ...body }), ...extra, updatedAt: now() })));
    }
    if (method === 'DELETE' && rest === '') {
      needAdmin(a);
      return deleteBucket(a, meta, query);
    }
    if (method === 'PUT' && rest === '/size') {
      needAdmin(a);
      if (meta.demo) throw new HttpError(409, `Demo buckets are fixed at ${DEMO_SIZE_GB} GB.`, 'DEMO_FIXED_SIZE');
      if (!isAllowedSize(body.gb)) throw new HttpError(400, `Choose a size from ${BUCKET_SIZES_GB.join(', ')} GB.`, 'INVALID_SIZE');
      try { return reply(200, await view(a, await store.setLimit(bid, meta, bytesForGb(body.gb), body.gb, now()))); }
      catch (error) {
        if (error.reason === 'below') throw new HttpError(409, 'This bucket already holds more than that.', 'SIZE_BELOW_USAGE');
        if (error.reason === 'stale') throw new HttpError(409, 'The size just changed. Reload and try again.', 'SIZE_CHANGED');
        throw error;
      }
    }
    if (method === 'POST' && rest === '/owners') {
      needAdmin(a);
      if (!validUid(body.uid)) throw new HttpError(400, 'Invalid account id.', 'INVALID_OWNER');
      if ((meta.owners || []).length >= LIMITS.maxOwners && !meta.owners.includes(body.uid)) throw new HttpError(409, 'This bucket has too many owners.', 'TOO_MANY_OWNERS');
      const { recorded } = await store.addOwner(bid, meta, body.uid, now());
      const fresh = await store.getMeta(bid, { consistent: true });
      // An owner added after the code was set: tell the album owner (never for an admin, who can never hold the code).
      if (recorded && !adminUids.includes(body.uid)) await alertOwner(fresh, 'owner-added');
      return reply(200, await view(a, fresh));
    }
    if ((m = rest.match(/^\/owners\/([^/]+)$/)) && method === 'DELETE') {
      needAdmin(a);
      if (!validUid(m[1])) throw new HttpError(400, 'Invalid account id.', 'INVALID_OWNER');
      await store.removeOwner(bid, m[1], now());
      return reply(200, await view(a, await store.getMeta(bid, { consistent: true })));
    }
    if (method === 'POST' && rest === '/freeze') { needAdmin(a); return reply(200, await view(a, await store.setState(bid, { frozen: Boolean(body.frozen), updatedAt: now() }))); }
    if (method === 'POST' && rest === '/pause') { needHost(a); return reply(200, await view(a, await store.setState(bid, { paused: Boolean(body.paused), updatedAt: now() }))); }
    if (method === 'GET' && rest === '/backups') { needAdmin(a); const [counts, c] = await Promise.all([store.backupCounts(bid), store.readCounters(bid)]); return reply(200, { ...counts, photoCount: c.photoCount, backupBytes: c.backupBytes }); }
    if (method === 'POST' && rest === '/backups/redrive') {
      needAdmin(a);
      // The cursor is sealed: the store's own one holds photo ids and times, which a locked album must not show.
      const scope = `redrive:${bid}`, { items, nextCursor } = await store.listUnbacked(bid, { ...pageArgs({ limit: body.limit ?? 50, cursor: openCursor(secret, body.cursor, scope) }), now: now() });
      await Promise.all(items.map(p => files.touch(p.imageKey)));
      return reply(200, { queued: items.length, nextCursor: sealCursor(secret, nextCursor, scope) });
    }
    // Brings back every restorable deleted photo, at most 50 records and about 20 seconds a call; pass nextCursor back until
    // it is null. Not gated by the album code, because it answers with counts only. Each photo follows the single restore's
    // rules (quota, deadline), and one that cannot come back is skipped, so a repeat restores nothing twice. A frozen
    // bucket is refused before the route (503 BUCKET_FROZEN), so no backup is ever copied for a restore that cannot land.
    if (method === 'POST' && rest === RESTORE_ALL) {
      needAdmin(a);
      const scope = `restore-all:${bid}`, started = now();
      let { items, nextCursor } = await store.listDeleted(bid, { limit: 50, cursor: openCursor(secret, body.cursor, scope) }), restored = 0, skipped = 0;
      for (const [i, d] of items.entries()) {
        if (i > 0 && now() - started >= RESTORE_ALL_MS) { nextCursor = store.deletedCursor(items[i - 1].deletedId); break; }
        if (!available(d, now())) continue;
        try { await restorePhoto(a, meta, d.deletedId, d.deletionId); restored += 1; }
        catch (error) { if (!(error instanceof HttpError)) throw error; skipped += 1; }
      }
      return reply(200, { restored, skipped, nextCursor: sealCursor(secret, nextCursor, scope) });
    }
    if (method === 'GET' && rest === '/deleted') { needAdmin(a); const { items, nextCursor } = await store.listDeleted(bid, pageArgs(query)); return reply(200, { items: items.filter(d => available(d, now())).map(deletedView), nextCursor }); }
    if ((m = rest.match(/^\/deleted\/([^/]+)\/restore$/)) && method === 'POST') {
      needAdmin(a);
      if (!/^[a-zA-Z0-9_-]{1,80}\.[a-f0-9]{32}$/.test(m[1])) throw new HttpError(400, 'Invalid photo.', 'INVALID_PHOTO_ID');
      return reply(200, await restorePhoto(a, meta, m[1]));
    }
    if (method === 'GET' && rest === '/photos') {
      const page = pageArgs(query);
      if (query.contributor !== undefined && !validId(query.contributor)) throw new HttpError(400, 'Invalid contributor.', 'INVALID_CONTRIBUTOR');
      if (query.contributor !== undefined && a.role === 'owner' && !a.isAdmin && !namesShown(meta)) throw new HttpError(403, 'Uploader names are hidden for this event.', 'NAMES_HIDDEN');
      // A guest is always scoped to their own id from the signed token. Whatever they pass as contributor is ignored.
      if (query.order !== undefined && !['newest', 'oldest'].includes(query.order)) throw new HttpError(400, 'order must be newest or oldest.', 'INVALID_ORDER');
      const { items, nextCursor } = await store.listPhotos(bid, { contributorId: a.role === 'guest' ? a.contributorId : query.contributor, ...page, order: query.order || 'newest' });
      // Owners get the bucket's real total on the first page, so the gallery never shows the page size as the count.
      const total = a.role === 'owner' && !page.cursor && query.contributor === undefined ? (await store.readCounters(bid)).photoCount : undefined;
      return reply(200, { items: items.map(photoFor(a, meta)), nextCursor, ...(total === undefined ? {} : { total }) });
    }
    if (method === 'POST' && rest === '/uploads') {
      guestOnly(a); const pid = photoId(body.photoId);
      const size = Number(body.size), thumbSize = Number(body.thumbSize);
      if (!Number.isInteger(size) || size < 1 || size > LIMITS.fileBytes || !Number.isInteger(thumbSize) || thumbSize < 1 || thumbSize > LIMITS.thumbBytes) throw new HttpError(400, 'Choose a smaller photo.', 'INVALID_PHOTO');
      const existing = await store.getPhoto(bid, pid);
      if (existing) { mayTouch(a, existing); if (!body.replace) return reply(200, { exists: publicPhoto(existing) }); } else if (meta.paused) throw paused();
      await checkPhone(bid, a);
      const delta = size + thumbSize - (existing?.bytes || 0);
      if (delta > 0 && (await store.readCounters(bid)).freeBytes < delta) throw full();
      const id = randomUUID().replaceAll('-', '');
      return reply(200, { uploadId: id, image: await files.presignPut(objectKeys.incomingImage(bid, pid, id), size), thumbnail: await files.presignPut(objectKeys.incomingThumb(bid, pid, id), thumbSize) });
    }
    if ((m = rest.match(/^\/photos\/([^/]+)(\/[a-z]+)?$/))) {
      const pid = photoId(m[1]), action = m[2] || '';
      if (method === 'POST' && action === '/commit') return reply(200, await commit(a, meta, pid, body));
      if (method === 'GET' && action === '/url') {
        const photo = await store.getPhoto(bid, pid); if (!photo) throw new HttpError(404, 'Photo not found.', 'PHOTO_NOT_FOUND'); mayTouch(a, photo);
        return reply(200, { url: await files.presignGet(query.kind === 'thumb' ? photo.thumbKey : photo.imageKey) });
      }
      if (method === 'DELETE' && action === '') { await deletePhoto(a, meta, pid); return reply(204); }
    }
    throw new HttpError(404, 'Not found.', 'NOT_FOUND');
  }

  // Bounded per bucket and per source address, because tokens are free to mint and need no login. All guests at a venue
  // can share one address, so that limit has to stay above a full room. The API also throttles this route overall.
  async function mint(event, id, body) {
    const name = cleanGuestName(body.name);
    const stamp = now(), retryAfter = String(Math.ceil((60000 - stamp % 60000) / 1000));
    const ip = event.requestContext?.http?.sourceIp;
    try {
      if (ip) await store.rateHit({ bucketId: id, key: `ip:${createHmac('sha256', secret).update(ip).digest('base64url').slice(0, 16)}`, max: mintPerIp, windowMs: 60000, now: stamp });
      await store.rateHit({ bucketId: id, key: 'bucket', max: mintPerBucket, windowMs: 60000, now: stamp });
    } catch (error) {
      if (error.conflict) throw new HttpError(429, 'Too many people are joining right now. Please try again shortly.', 'RATE_LIMITED', retryAfter);
      throw error;
    }
    const contributorId = randomUUID();
    if (name) await store.setContributorName(id, contributorId, name, stamp);
    return reply(200, { contributorId, ...(name ? { name } : {}), token: signGuestToken(secret, id, contributorId, stamp) });
  }

  const songRevision = song => song?.revision ?? song?.key ?? null;
  const newSongRevision = () => randomUUID().replaceAll('-', '');
  const songChanged = () => new HttpError(409, 'The song changed in another tab. Reload and try again.', 'SONG_CONFLICT');
  const songIncomplete = () => new HttpError(400, 'The upload did not finish. Please retry.', 'UPLOAD_INCOMPLETE');
  const songResponse = song => reply(200, { eventId: song.eventId, size: song.size, updatedAt: song.updatedAt });
  // Immediate cleanup is best effort across invocations. The attempt remains
  // queued until every exact-key purge succeeds.
  async function cleanSong(song) {
    if (!song) return;
    const keys = [song.previousKey, song.uploadId && songUploadKey(song.eventId, song.uploadId)].filter(Boolean);
    await purgeSongFiles(files, keys);
    if (song.revision) await store.deleteSongAttempt(song);
  }

  async function discardSongAttempt(attempt) {
    await purgeSongFiles(files, [attempt.key]);
    await store.deleteSongAttempt(attempt);
  }

  // Event songs for invitations. Admins upload; anyone with the event id can play the current song.
  async function songRoute(auth, method, [, rawId, sub = ''], body) {
    let eventId;
    try { eventId = decodeURIComponent(rawId); } catch { eventId = null; }
    if (!validEventId(eventId)) throw new HttpError(400, 'Invalid event.', 'INVALID_EVENT');
    if (method === 'GET' && sub === '/song') {
      const song = await store.getSong(eventId);
      if (!song?.key) throw new HttpError(404, 'This event has no song.', 'NO_SONG');
      const expiresIn = 900, url = await files.presignGet(song.key, { contentType: 'audio/mpeg', expiresIn });
      // Cacheable for well under the URL's life, so a cached answer still plays.
      return reply(200, { url, expiresAt: now() + expiresIn * 1000, updatedAt: song.updatedAt, size: song.size }, { 'cache-control': 'public, max-age=300' });
    }
    const a = await auth(method === 'DELETE' && sub === '');
    if (a.cleanup) {
      // Event demo status lives in Firestore. Protect any same-ID non-demo bucket.
      const bucket = await store.getMeta(eventId, { consistent: true });
      if (bucket && bucket.demo !== true) throw adminOnly();
    } else needAdmin(a);
    const current = await store.getSong(eventId);
    const baseRevision = songRevision(current);
    if (method === 'POST' && sub === '/song/uploads') {
      const size = Number(body.size);
      if (!Number.isInteger(size) || size < 1 || size > SONG_MAX_BYTES) throw new HttpError(400, 'Choose an MP3 of up to 15 MB.', 'INVALID_AUDIO');
      const id = newSongRevision();
      await store.putSongUpload(eventId, id, baseRevision, now() + 600_000);
      return reply(200, { uploadId: id, upload: await files.presignPutAudio(songUploadKey(eventId, id), size) });
    }
    if (method === 'POST' && sub === '/song/commit') {
      const id = uploadId(body.uploadId);
      if (current?.uploadId === id) { await cleanSong(current); return songResponse(current); }
      const grant = await store.getSongUpload(eventId, id);
      if (!grant || grant.expiresAt <= now()) throw songIncomplete();
      if (grant.baseRevision !== baseRevision) throw songChanged();
      await cleanSong(current);

      const revision = newSongRevision(), key = songKey(eventId, id, revision);
      const source = songUploadKey(eventId, id);
      const attempt = { eventId, revision, key, uploadId: id, ...(current?.key ? { previousKey: current.key } : {}) };
      await store.putSongAttempt(attempt, now());
      // Copy to an attempt-specific key: the upload URL can still overwrite the staging key,
      // and two retries for one upload must never delete or change each other's candidate.
      if (!await files.copy(source, key)) {
        await discardSongAttempt(attempt);
        const winner = await store.getSong(eventId);
        if (winner?.uploadId === id) return songResponse(winner);
        throw songIncomplete();
      }
      let song;
      try {
        const head = await files.head(key);
        if (!head) throw songIncomplete();
        if (head.size > SONG_MAX_BYTES) throw new HttpError(400, 'Choose an MP3 of up to 15 MB.', 'INVALID_AUDIO');
        const start = id3Skip(await files.readRange(key, Math.min(10, head.size)) || Buffer.alloc(0));
        const frames = start < head.size ? await files.readRange(key, Math.min(4096, head.size - start), start) : null;
        if (!frames || !looksLikeMp3(frames)) throw new HttpError(400, 'This file is not an MP3.', 'INVALID_AUDIO');
        song = { ...attempt, size: head.size, updatedAt: now(), updatedBy: a.uid };
      } catch (error) {
        await discardSongAttempt(attempt);
        throw error;
      }
      try {
        try { await store.putSong(song, baseRevision); }
        catch (error) {
          if (error.conflict) throw error;
          // Retry the same candidate. A lost write response must never create
          // a second permanent object or invalidate a song that was published.
          await store.putSong(song, baseRevision);
        }
      } catch (error) {
        const winner = await store.getSong(eventId);
        // A transport retry can observe the condition fail after its first write succeeded.
        if (winner?.key === key) { await cleanSong(winner); return songResponse(winner); }
        // An ambiguous write could still publish while its base revision is current.
        if (!error.conflict && songRevision(winner) === baseRevision) throw error;
        await discardSongAttempt(attempt);
        if (winner?.uploadId === id) { await cleanSong(winner); return songResponse(winner); }
        throw songChanged();
      }
      await cleanSong(song);
      return songResponse(song);
    }
    if (method === 'DELETE' && (sub === '/song' || sub === '')) {
      await cleanSong(current);
      // Keep a short-lived fence even when no song exists, so an upload granted before
      // the delete cannot bring it back. The fence outlives all outstanding upload grants.
      const removed = { eventId, revision: newSongRevision(), ttl: Math.ceil(now() / 1000) + 86400, ...(current?.key ? { previousKey: current.key } : {}) };
      await store.putSongAttempt(removed, now());
      await store.putSong(removed, baseRevision);
      await cleanSong(removed);
      return reply(204);
    }
    throw new HttpError(404, 'Not found.', 'NOT_FOUND');
  }

  return async function handler(event) {
    try {
      const method = event.requestContext.http.method, path = event.rawPath, query = event.queryStringParameters || {};
      if (method === 'OPTIONS') return reply(204);
      if (event.body && event.body.length > 64 * 1024) throw new HttpError(413, 'Request too large.', 'TOO_LARGE');
      let body = {};
      if (event.body) {
        try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body); } catch { throw new HttpError(400, 'Invalid request.', 'INVALID_REQUEST'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid request.', 'INVALID_REQUEST');
      }
      const headers = event.headers || {};
      const auth = async (allowCleanup = false) => {
        const caller = await authenticate(headers);
        if (caller.cleanup && !allowCleanup) throw adminOnly();
        return caller;
      };
      const songPath = path.match(/^\/events\/([^/]+)(\/song(?:\/uploads|\/commit)?)?$/);
      if (songPath) return await songRoute(auth, method, songPath, body);
      if (method === 'GET' && path === '/admin/trash') {
        needAdmin(await auth());
        const { limit, cursor } = pageArgs(query);
        const page = await store.listPurgeQueue({ limit: Math.min(limit, 50), cursor });
        const metas = (await store.getMetas(page.ids)).filter(m => undoable(m, now()));
        const items = await Promise.all(metas.map(async m => ({
          id: m.bucketId, name: m.name, date: m.date, deletedAt: m.deleteRequestedAt, purgeAt: m.purgeAt,
          photoCount: (await store.readCounters(m.bucketId, { consistent: true })).photoCount,
        })));
        return reply(200, { items, nextCursor: page.nextCursor });
      }
      if (path === '/admin/backups') {
        if (method !== 'GET') throw new HttpError(404, 'Not found.', 'NOT_FOUND');
        const a = await auth();
        needAdmin(a);
        return reply(200, await store.failedBackupCounts());
      }
      if (path === '/owner/create' || path === '/owner/list') {
        if (!(method === 'POST' && path === '/owner/create') && !(method === 'GET' && path === '/owner/list')) throw new HttpError(404, 'Not found.', 'NOT_FOUND');
        const a = await auth(path === '/owner/list');
        needHost(a);
        return await (path === '/owner/create' ? createBucket(a, body) : listBuckets(a, query));
      }
      const match = path.match(/^\/b\/([^/]+)(\/.*)?$/);
      if (!match) throw new HttpError(404, 'Not found.', 'NOT_FOUND');
      const id = match[1], rest = match[2] || '';
      if (!validBucketId(id)) throw noBucket();
      if ((method === 'GET' && rest === '/public') || (method === 'POST' && rest === '/guest')) {
        const meta = await store.getMeta(id, { consistent: true });
        assertUsable(meta, null, method, rest);
        return rest === '/public' ? reply(200, publicMeta(meta)) : await mint(event, id, body);
      }
      const a = await auth(method === 'DELETE' && rest === '' && query.confirm === id);
      if (a.cleanup) {
        const meta = await store.getMeta(id, { consistent: true });
        if (meta?.demo !== true || meta.status === 'deleting') throw adminOnly();
        return await deleteBucket(a, meta, query);
      }
      return await route(method, rest, query, body, a, await loadFor(a, id, method, rest), event.headers || {});
    } catch (error) {
      if (error instanceof HttpError) return reply(error.status, { error: error.message, code: error.code, ...error.extra }, error.retryAfter ? { 'retry-after': error.retryAfter } : {});
      if (error.invalidCursor) return reply(400, { error: 'Invalid page cursor.', code: 'INVALID_CURSOR' });
      if (error.busy) return reply(503, { error: 'Things are busy right now. Please try again.', code: 'BUSY' }, { 'retry-after': '1' });
      if (error.conflict) return reply(409, { error: 'This changed in the meantime. Please reload and try again.', code: 'CONFLICT' });
      console.error(JSON.stringify({ unhandled: error.name, message: error.message })); return reply(500, { error: 'Something went wrong. Please try again.', code: 'INTERNAL' });
    }
  };
}
