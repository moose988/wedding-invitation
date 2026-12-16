// Emulator mode only: the real Photo Bucket handler (backend/src) running in this process, over the repo's in-memory
// table and a small file-backed object store in /.local-buckets/, so buckets work end to end with no AWS at all.
// Nothing here can reach a real API: there is no outbound network call anywhere in this file.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBackupHandler } from '../backend/src/backup.mjs';
import { createHandler } from '../backend/src/handler.mjs';
import { createAdminSweep, createDemoSweep, purgeTombstone } from '../backend/src/purge.mjs';
import { createStore } from '../backend/src/store.mjs';
import { FakeDynamo } from '../backend/test/helpers.mjs';

export const LOCAL_GUEST_SECRET = 'local-emulator-only-guest-secret-not-for-production';
export const API_PREFIX = '/__photo_bucket_api', STORAGE_ROUTE = '/__photo_bucket_storage', OBJECT_ROUTE = '/__local_bucket_object';
const MAX_OBJECT = 20 * 1024 * 1024 + 1; // photos up to 20 MiB; songs up to 15 MB fit too

// The one decision the dev server makes. In emulator mode the answer never contains the configured live API URL.
export function bucketApiTarget({ emulatorMode, liveApiUrl }) {
  return emulatorMode ? { kind: 'local' } : { kind: 'live', url: liveApiUrl || null };
}
export const isLoopback = address => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);

const encodeItem = item => JSON.stringify(item, (_, v) => (v instanceof Set ? { $set: [...v] } : v));
const decodeItem = text => JSON.parse(text, (_, v) => (v && typeof v === 'object' && Array.isArray(v.$set) ? new Set(v.$set) : v));
async function atomicWrite(file, data) { const tmp = `${file}.${process.pid}.tmp`; await writeFile(tmp, data); await rename(tmp, file); }

// Same interface as backend/src/files.mjs, kept on disk. Versions and delete markers behave like a versioned bucket.
function diskFiles({ dir, origin, signKey }) {
  const indexFile = path.join(dir, 'objects.json'), blobs = path.join(dir, 'blobs');
  const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : { photos: {}, backups: {} };
  const events = [];
  let indexWrite = Promise.resolve(), pendingIndexWrite = null;
  function saveIndex() {
    // Uploads, commits and backups share one index and one atomic-write temp file. Saves are coalesced: at most one
    // write runs and one waits, and the waiting one snapshots the index when it starts, so it includes every change made
    // before it, and memory stays flat under load (one snapshot per change used to pile up). A later save proceeds after a disk error.
    if (pendingIndexWrite) return pendingIndexWrite;
    pendingIndexWrite = indexWrite.catch(() => {}).then(() => { pendingIndexWrite = null; return atomicWrite(indexFile, JSON.stringify(index)); });
    indexWrite = pendingIndexWrite;
    return indexWrite;
  }
  const list = (name, key) => (index[name === 'backups' ? 'backups' : 'photos'][key] ||= []);
  const current = (name, key) => { const v = index[name === 'backups' ? 'backups' : 'photos'][key]?.at(-1); return v && !v.marker ? v : null; };
  const blob = async v => readFile(path.join(blobs, v.blob));
  // Blobs are named by content, so two uploads of identical bytes share a file. Write to a unique temp file and rename,
  // so a reader never sees a half-written blob while another upload of the same bytes is being stored.
  let tmpSeq = 0;
  async function store(body) { const id = createHash('sha256').update(body).digest('hex'), file = path.join(blobs, id); if (existsSync(file)) return id; const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`; await writeFile(tmp, body); await rename(tmp, file); return id; }
  // Serialize file creation with garbage collection so a simultaneous upload
  // cannot reuse a blob between its last reference check and unlink.
  let writes = Promise.resolve();
  function serialize(task) {
    const result = writes.then(task);
    writes = result.catch(() => {});
    return result;
  }
  function put(name, key, body) {
    return serialize(async () => {
      list(name, key).push({ blob: await store(body), size: body.length });
      await saveIndex();
    });
  }
  const pendingRemoval = new Set();
  function purgeKeys(name, keys) {
    return serialize(async () => {
      const map = index[name === 'backups' ? 'backups' : 'photos'];
      for (const key of keys) {
        for (const v of map[key] || []) if (/^[a-f0-9]{64}$/.test(v.blob)) pendingRemoval.add(v.blob);
        delete map[key];
      }
      await saveIndex();
      for (const objects of Object.values(index)) {
        for (const versions of Object.values(objects)) for (const v of versions) pendingRemoval.delete(v.blob);
      }
      for (const id of pendingRemoval) {
        try { await unlink(path.join(blobs, id)); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        pendingRemoval.delete(id);
      }
    });
  }
  const sign = (method, key, size, exp) => createHmac('sha256', signKey).update(`${method}\n${key}\n${size}\n${exp}`).digest('base64url');
  const signed = (method, key, size) => { const exp = Date.now() + (method === 'PUT' ? 600 : 300) * 1000; const q = new URLSearchParams({ k: key, m: method, s: String(size), e: String(exp), sig: sign(method, key, size, exp) }); return `${origin}${OBJECT_ROUTE}?${q}`; };
  const files = {
    events, save: saveIndex,
    async init() { await mkdir(blobs, { recursive: true }); },
    verify(url, method) {
      const q = url.searchParams, key = q.get('k'), size = q.get('s'), exp = Number(q.get('e')), given = Buffer.from(q.get('sig') || '', 'base64url'), want = Buffer.from(sign(q.get('m'), key, size, exp), 'base64url');
      if (url.origin !== origin || url.pathname !== OBJECT_ROUTE || q.get('m') !== method || !key || given.length !== want.length || !timingSafeEqual(given, want) || !(exp > Date.now())) return null;
      return { key, size: Number(size) };
    },
    putSigned: (key, body) => put('photos', key, body),
    async getCurrent(key) { const v = current('photos', key); return v ? blob(v) : null; },
    presignPut: async (key, size) => ({ url: signed('PUT', key, size), headers: { 'content-type': 'image/jpeg' } }),
    presignGet: async key => signed('GET', key, 0),
    presignPutAudio: async (key, size) => ({ url: signed('PUT', key, size), headers: { 'content-type': 'audio/mpeg' } }),
    async purgeAudio(prefix, keep) { if (!/^audio\/[^/]+\/$/.test(prefix)) throw new Error('bad prefix'); for (const k of Object.keys(index.photos)) if (k.startsWith(prefix) && k !== keep) delete index.photos[k]; await files.save(); },
    head: async key => { const v = current('photos', key); return v ? { size: v.size } : null; },
    readRange: async (key, length, start = 0) => { const v = current('photos', key); return v ? (await blob(v)).subarray(start, start + length) : null; },
    readTail: async (key, length) => { const v = current('photos', key); if (!v) return null; const b = await blob(v); return b.subarray(Math.max(0, b.length - length)); },
    readFull: async key => { const v = current('photos', key); return v ? blob(v) : null; },
    async copy(from, to) { const v = current('photos', from); if (!v) return false; list('photos', to).push({ ...v }); events.push(to); await files.save(); return true; },
    async touch(key) { const v = current('photos', key); if (v) { list('photos', key).push({ ...v }); events.push(key); await files.save(); } },
    async restoreFromBackup(backupKey, imageKey) { const v = current('backups', backupKey); if (!v) return false; list('photos', imageKey).push({ ...v }); events.push(imageKey); await files.save(); return true; },
    putBackup: (key, body) => put('backups', key, body),
    async remove(keys) { keys.filter(Boolean).forEach(k => list('photos', k).push({ marker: true })); await files.save(); },
    purgeKeys,
    async purge(name, prefix) {
      if (!/^(buckets|incoming)\/[a-z0-9-]+\/$/.test(prefix)) throw new Error('bad prefix');
      const map = index[name === 'backups' ? 'backups' : 'photos'];
      await purgeKeys(name, Object.keys(map).filter(k => k.startsWith(prefix)));
      return true;
    },
  };
  return files;
}

// Local stand-in for SES (dev server only): album code emails are appended to <dir>/outbox.jsonl and never sent anywhere.
// The backend only accepts an https link base, so links are made for https://<this origin> and turned back into the
// plain http local origin when stored. Read the newest line to open a reset link by hand.
export function localOutboxMailer({ dir, origin }) {
  const file = path.join(dir, 'outbox.jsonl'), secure = origin.replace(/^http:/, 'https:');
  const linkBase = `${secure}/photo-bucket-reset.html`;
  const escaped = linkBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    linkBase, file,
    async sendMail({ to, subject, text }) {
      const found = new RegExp(`${escaped}[^\\s"<>]*`).exec(text || '')?.[0] || null;
      // Email links may open in a fresh tab without the emulator session flag.
      const link = found && origin + found.slice(secure.length).replace('#token=', '&emulator=1#token=');
      await mkdir(dir, { recursive: true });
      await appendFile(file, JSON.stringify({ at: new Date().toISOString(), to, subject, link }) + '\n');
      console.log(`Local album code mail written to ${path.basename(dir)}/outbox.jsonl (not sent).`); // no address or link in the log
    },
    async read() { try { return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; /* no mail yet */ } },
  };
}

// verifyOwner(token) -> { uid, email } (or a plain uid) and listAdminUids() -> uid[] are injected: the dev server passes
// Firebase emulator checks. `mail` (from localOutboxMailer) turns the forgotten code feature on locally; without it the reset
// routes answer 503 RESET_DISABLED, as in a stack where FORGOT_CODE_ENABLED is off.
export async function createLocalBucketBackend({ dir, origin, verifyOwner, listAdminUids, sweepEveryMs = 60_000, mail = null }) {
  await mkdir(dir, { recursive: true });
  const dbFile = path.join(dir, 'table.json'), dynamo = new FakeDynamo();
  if (existsSync(dbFile)) for (const line of readFileSync(dbFile, 'utf8').split('\n').filter(Boolean)) dynamo.put(decodeItem(line));
  const files = diskFiles({ dir, origin, signKey: `${LOCAL_GUEST_SECRET}:objects` }); await files.init();
  const store = createStore({ client: dynamo, table: 'local' });
  const backup = createBackupHandler({ store, files });
  const saveDb = () => atomicWrite(dbFile, dynamo.dump().map(encodeItem).join('\n'));
  // Backups run after the response, like the SQS pipeline; a failure is retried on the next request.
  let work = Promise.resolve(), drainQueued = null;
  // Coalesced like the index: requests arriving while a drain waits share it instead of queueing one table dump each.
  const drain = () => { if (drainQueued) return drainQueued; drainQueued = work = work.then(async () => { drainQueued = null;
    const keys = files.events.splice(0);
    if (keys.length) {
      const { batchItemFailures } = await backup({ Records: keys.map(key => ({ messageId: key, body: JSON.stringify({ Records: [{ eventTime: new Date().toISOString(), s3: { object: { key } } }] }) })) });
      const failed = new Set(batchItemFailures.map(f => f.itemIdentifier)); setTimeout(() => { files.events.push(...keys.filter(k => failed.has(k))); }, 5000).unref();
    }
    await saveDb();
  }).catch(error => console.error('Local bucket backups:', error.message)); return work; };
  const sweep = () => { work = work.then(async () => { await createDemoSweep({ store, files })(); await createAdminSweep({ store, files })(); await saveDb(); }).catch(error => console.error('Local bucket sweep:', error.message)); return work; };
  const timer = sweepEveryMs ? setInterval(sweep, sweepEveryMs) : null; timer?.unref();

  async function readBody(req, limit) {
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > limit) return null; chunks.push(chunk); }
    return Buffer.concat(chunks);
  }
  const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'cache-control': 'no-store', ...headers }); res.end(body); };

  async function handleApi(req, res, requestUrl) {
    const body = await readBody(req, 64 * 1024 + 1);
    const adminUids = await listAdminUids();
    const handler = createHandler({ store, files, secret: LOCAL_GUEST_SECRET, adminUids, verifyOwner, purgePhotoFiles: tombstoneId => purgeTombstone({ store, files, tombstoneId }), ...(mail ? { sendMail: mail.sendMail, forgotCode: { enabled: true, linkBase: mail.linkBase } } : {}) });
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const reply = await handler({ requestContext: { http: { method: req.method, sourceIp: req.socket.remoteAddress } }, rawPath: requestUrl.pathname.slice(API_PREFIX.length) || '/', queryStringParameters: Object.fromEntries(requestUrl.searchParams), headers, body: body === null ? 'x'.repeat(64 * 1024 + 1) : body.length ? body.toString('utf8') : undefined });
    send(res, reply.statusCode, reply.body, reply.headers);
    drain();
  }
  // The browser reaches objects through STORAGE_ROUTE?url=<signed url>, as it does in live preview; the URL must be ours.
  async function handleStorage(req, res, requestUrl) {
    let url;
    try { url = requestUrl.pathname === OBJECT_ROUTE ? requestUrl : new URL(requestUrl.searchParams.get('url')); } catch { return send(res, 400, 'Invalid storage URL'); }
    const grant = files.verify(url, req.method);
    if (!grant) return send(res, 403, 'Invalid or expired storage URL');
    if (req.method === 'PUT') {
      if (Number(req.headers['content-length']) !== grant.size) return send(res, 403, 'Size does not match the signed size');
      const body = await readBody(req, Math.min(grant.size, MAX_OBJECT));
      if (!body || body.length !== grant.size) return send(res, 403, 'Size does not match the signed size');
      await files.putSigned(grant.key, body); return send(res, 200, '', { etag: `"${createHash('md5').update(body).digest('hex')}"` });
    }
    const object = await files.getCurrent(grant.key);
    return object ? send(res, 200, object, { 'content-type': grant.key.endsWith('.mp3') ? 'audio/mpeg' : 'image/jpeg' }) : send(res, 404, 'Not found');
  }
  return {
    handle: (req, res, requestUrl) => (requestUrl.pathname.startsWith(`${API_PREFIX}/`) ? handleApi(req, res, requestUrl) : handleStorage(req, res, requestUrl)),
    idle: () => drain(), sweep, close: () => timer && clearInterval(timer), store, dynamo,
  };
}

import { sessionFromPayload } from '../backend/src/session-claims.mjs';

// Firebase emulator wiring for the dev server. Requires the emulator env vars to be set already.
export async function createEmulatorBucketBackend({ root, origin, projectId = 'demo-wedding-security' }) {
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Local buckets need the Firebase emulators.');
  const [{ getApps, initializeApp }, { getAuth }, { getFirestore }] = await Promise.all([import('firebase-admin/app'), import('firebase-admin/auth'), import('firebase-admin/firestore')]);
  const app = getApps()[0] || initializeApp({ projectId });
  const auth = getAuth(app), db = getFirestore(app);
  const dir = path.join(root, '.local-buckets');
  return createLocalBucketBackend({
    dir, origin,
    // The email claim is needed to set an album code (400 NO_EMAIL otherwise), as with the live API.
    verifyOwner: async token => { const claims = await auth.verifyIdToken(token, true); return { uid: claims.uid, email: claims.email || null, ...sessionFromPayload(claims) }; },
    // Forgotten code by email works locally against the outbox file. LOCAL_FORGOT_CODE=off shows the switched off state.
    mail: process.env.LOCAL_FORGOT_CODE === 'off' ? null : localOutboxMailer({ dir, origin }),
    listAdminUids: async () => (await db.collection('platformAdmins').where('enabled', '==', true).get()).docs.map(d => d.id),
  });
}
