import { purgeSongFiles } from './files.mjs';
import { DEMO_ID, TOMBSTONE_ID, photoObjects, songUploadKey, validBucketId } from './lib.mjs';

// Permanent delete of one guest photo. Takes only a tombstone id, and acts only if that tombstone exists and nothing
// still owns the upload: not a live photo, not an owner's audit record. This is the only path from the API to version
// deletion, so what the API role can destroy is limited to what it has first removed from the table.
export async function purgeTombstone({ store, files, tombstoneId }) {
  const m = String(tombstoneId).match(TOMBSTONE_ID);
  if (!m) throw new Error('Invalid tombstone id.');
  const [, bucketId, photoId, uploadId] = m, tombId = `${photoId}.${uploadId}`;
  if (!await store.getTombstone(bucketId, tombId)) return { purged: false, reason: 'no-tombstone' };
  const live = await store.getPhoto(bucketId, photoId);
  if (live?.uploadId === uploadId || await store.getDeleted(bucketId, tombId)) return { purged: false, reason: 'still-owned' };
  const objects = photoObjects(bucketId, photoId, uploadId);
  await files.purgeKeys('photos', objects.photos); await files.purgeKeys('backups', objects.backups);
  return { purged: true };
}

// META goes last, so a crash at any step leaves the bucket findable and the next run finishes it. Each step only lists
// what still exists, which makes re-running harmless.
export async function purgeBucket({ store, files, bucketId, hasTime = () => true }) {
  if (!validBucketId(bucketId)) throw new Error('Invalid bucket id.');
  for (const [target, prefix] of [['photos', `buckets/${bucketId}/`], ['photos', `incoming/${bucketId}/`], ['backups', `buckets/${bucketId}/`]]) {
    if (!await files.purge(target, prefix, hasTime)) return { done: false };
  }
  let cursor;
  do {
    if (!hasTime()) return { done: false };
    const page = await store.listBucketItems(bucketId, cursor);
    await store.deleteItems(page.keys); cursor = page.nextCursor;
  } while (cursor);
  await store.deleteMeta(bucketId);
  return { done: true };
}

// The one test the demo sweep applies. All three must hold; an index entry alone proves nothing.
export const isExpiredDemo = (id, meta, now) => DEMO_ID.test(id) && meta?.bucketId === id && meta.demo === true && Number.isFinite(meta.expiresAt) && meta.expiresAt <= now;
const timeLeft = context => () => (context?.getRemainingTimeInMillis ? context.getRemainingTimeInMillis() > 30_000 : true);

// Scheduled. Takes no input from its event. Its IAM role (template.yaml) reaches only demo- keys and prefixes, so even
// with a bug here it could not touch a real customer's bucket.
export const createDemoSweep = ({ store, files, now = Date.now }) => async (_event, context) => {
  const hasTime = timeLeft(context), result = { purged: 0, unfinished: 0, refused: 0, failed: 0 };
  let cursor;
  do {
    const page = await store.listExpiredDemos({ now: now(), cursor });
    for (const id of page.ids) {
      if (!hasTime()) { result.unfinished += 1; continue; }
      try {
        const meta = await store.getMeta(id, { consistent: true });
        if (!isExpiredDemo(id, meta, now())) { result.refused += 1; continue; }
        await store.markDeleting(id, meta, { stamp: now() });
        const { done } = await purgeBucket({ store, files, bucketId: id, hasTime });
        result[done ? 'purged' : 'unfinished'] += 1;
      } catch (error) { result.failed += 1; console.error(JSON.stringify({ sweep: 'demo', bucketId: id, error: error.name || error.message })); }
    }
    cursor = page.nextCursor;
  } while (cursor);
  console.log(JSON.stringify({ sweep: 'demo', ...result }));
  return result;
};

// Old backed up deletes have no sparse index. Walk ALL once, checkpointing
// each page so a timeout cannot starve older buckets. Never shorten a window.
async function migrateLegacy(store, now, hasTime) {
  let { done, cursor, photoCursor, bucketId } = await store.migrationProgress() || {};
  if (done) return;
  while (hasTime()) {
    const page = await store.listBuckets({ limit: 1, cursor });
    const id = page.ids[0];
    if (id) {
      if (bucketId !== id) photoCursor = undefined;
      do {
        const photos = await store.listDeleted(id, { limit: 100, cursor: photoCursor });
        for (const d of photos.items) {
          if (d.purgeAt !== undefined || d.restoredAt) continue;
          if (!hasTime()) return;
          try { await store.migrateDeleted(id, d, now()); }
          catch (e) { if (!e.conflict) throw e; }
        }
        photoCursor = photos.nextCursor;
        if (photoCursor) await store.saveMigration({ cursor, photoCursor, bucketId: id });
      } while (photoCursor && hasTime());
      if (photoCursor) return;
    }
    cursor = page.nextCursor;
    await store.saveMigration(cursor ? { cursor } : { done: true });
    if (!cursor) return;
  }
}

async function purgeOwnerPhoto(store, files, { id, deletedId, due }, now) {
  if (!TOMBSTONE_ID.test(id + '/' + deletedId)) return false;
  const d = await store.getDeleted(id, deletedId);
  if (!d?.deletionId || d.restoredAt || d.purgeAt !== due || due > now ||
      d.deletedId !== deletedId || d.id + '.' + d.uploadId !== deletedId || d.bucketId !== id) return false;
  const claimed = await store.claimPhoto(id, d, now);
  if (!claimed?.purging || claimed.deletionId !== d.deletionId) return false;
  if ((await store.getPhoto(id, d.id))?.uploadId === d.uploadId) return false;
  const keys = photoObjects(id, d.id, d.uploadId);
  await files.purgeKeys('photos', keys.photos);
  await files.purgeKeys('backups', keys.backups);
  // A legacy restore can still be copying for up to the API timeout.
  if (d.legacy && now - claimed.purging < 30000) return false;
  await store.finishPhoto(id, claimed);
  return true;
}

// Scheduled. Purges only buckets an admin explicitly deleted through the API: listed in the PURGE index AND still
// marked deleting on the record itself. It also repeats the purge of each guest-deleted photo once its tombstone is
// due, which catches a failed first purge and a backup that was already running when the guest deleted.
export const createAdminSweep = ({ store, files, now = Date.now }) => async (_event, context) => {
  const hasTime = timeLeft(context), result = { purged: 0, unfinished: 0, refused: 0, failed: 0, photos: 0, songs: 0 };
  let cursor;
  do {
    const page = await store.listDueTombstones({ now: now(), cursor });
    for (const t of page.items) {
      if (!hasTime()) { result.unfinished += 1; continue; }
      try {
        await purgeTombstone({ store, files, tombstoneId: t.tombstoneId });
        await store.deleteItems([t.key]); result.photos += 1;
      } catch (error) { result.failed += 1; console.error(JSON.stringify({ sweep: 'photo', bucketId: t.bucketId, error: error.name || error.message })); }
    }
    cursor = page.nextCursor;
  } while (cursor);
  do {
    const page = await store.listDueOwnerPhotos({ now: now(), cursor });
    for (const row of page.items) {
      if (now() - row.due > 3600000) result.overdue = (result.overdue || 0) + 1;
      if (!hasTime()) { result.unfinished++; continue; }
      try {
        if (await purgeOwnerPhoto(store, files, row, now())) result.photos++;
        else result.unfinished++;
      } catch (error) { result.failed += 1; console.error(JSON.stringify({ sweep: 'owner', bucketId: row.id, error: error.name || error.message })); }
    }
    cursor = page.nextCursor;
  } while (cursor && hasTime());
  cursor = undefined;
  do {
    const page = await store.listPurgeQueue({ now: now(), cursor });
    for (const id of page.ids) {
      if (!hasTime()) { result.unfinished += 1; continue; }
      try {
        const meta = await store.getMeta(id, { consistent: true });
        if (meta?.bucketId !== id || meta.status !== 'deleting' || meta.purgeAt > now()) { result.refused += 1; continue; }
        if (now() - (meta.purgeAt ?? meta.deleteRequestedAt) > 3600000) result.overdue = (result.overdue || 0) + 1;
        await store.claimBucket(id, meta, now());
        const { done } = await purgeBucket({ store, files, bucketId: id, hasTime });
        result[done ? 'purged' : 'unfinished'] += 1;
      } catch (error) { result.failed += 1; console.error(JSON.stringify({ sweep: 'admin', bucketId: id, error: error.name || error.message })); }
    }
    cursor = page.nextCursor;
  } while (cursor);
  do {
    const page = await store.listDueSongAttempts({ now: now(), cursor });
    for (const key of page.keys) {
      if (!hasTime()) { result.unfinished += 1; continue; }
      try {
        const attempt = await store.claimSongAttempt(key, now());
        if (!attempt) continue;
        // An unpublished copy cannot become current after the claim. A published
        // copy belongs to the active song or a later attempt that replaced it.
        const keys = attempt.published
          ? [attempt.previousKey, attempt.uploadId && songUploadKey(attempt.eventId, attempt.uploadId)]
          : [attempt.key];
        await purgeSongFiles(files, keys.filter(Boolean));
        await store.deleteSongAttempt(attempt);
        result.songs += 1;
      } catch (error) { result.failed += 1; console.error(JSON.stringify({ sweep: 'song', error: error.name || error.message })); }
    }
    cursor = page.nextCursor;
  } while (cursor);
  try { await migrateLegacy(store, now, hasTime); } catch (error) { result.failed += 1; console.error(JSON.stringify({ sweep: 'migrate', error: error.name || error.message })); }
  console.log(JSON.stringify({ sweep: 'admin', ...result }));
  return result;
};
