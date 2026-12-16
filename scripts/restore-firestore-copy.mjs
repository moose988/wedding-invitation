#!/usr/bin/env node
// Mo only. Point --dir at the local copy containing v1/ with object keys intact.
// FIRESTORE_EMULATOR_HOST=localhost:8080 node scripts/restore-firestore-copy.mjs --dir copy --event ID
// Choose --business instead for all non-wedding groups. Add --apply to write.
// Production requires --apply --project ID and typed confirmation and only creates missing documents.
// Emulator only: --overwrite merges differing documents. Arrays are replaced in full with sanitized copies.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { patternFor, safeDocumentId, sanitizeDocument, SCHEMA_VERSION } from '../backend/src/firestore-backup/schema.mjs';

const LIMIT = 450;
class Refusal extends Error {}

function optionsFor(args, env) {
  const { values: options, tokens } = parseArgs({ args, tokens: true, options: {
    dir: { type: 'string' }, event: { type: 'string' }, business: { type: 'boolean' },
    project: { type: 'string' }, apply: { type: 'boolean' }, overwrite: { type: 'boolean' },
  } });
  if (new Set(tokens.map(t => t.name)).size !== tokens.length) throw new Refusal('Repeated option.');
  if (!options.dir?.trim()) throw new Refusal('Provide --dir.');
  if ((options.event !== undefined) === Boolean(options.business)) throw new Refusal('Choose either --event ID or --business.');
  if (!options.business) safeDocumentId(options.event);
  const host = env.FIRESTORE_EMULATOR_HOST;
  options.emulator = Boolean(host);
  options.project = options.project?.trim();
  if (host) {
    if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host)) throw new Refusal('Use a loopback Firestore emulator.');
    options.project ||= env.GCLOUD_PROJECT || 'demo-wedding-security';
    if (!options.project.startsWith('demo-')) throw new Refusal('Emulator projects must start with demo-.');
  } else if (options.overwrite) {
    throw new Refusal('--overwrite is emulator-only. Production only creates missing documents. Restore into the emulator and compare by hand.');
  } else if (!options.apply || !options.project) {
    throw new Refusal('Set FIRESTORE_EMULATOR_HOST or supply both --apply and --project for production.');
  }
  return options;
}

export function restoreValue(value) {
  if (Array.isArray(value)) return value.map(restoreValue);
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value);
  if (Object.hasOwn(value, '$ts') || Object.hasOwn(value, '$double')) {
    if (entries.length === 1 && Number.isFinite(value.$ts)) return Timestamp.fromMillis(value.$ts);
    if (entries.length === 1 && ['NaN','Infinity','-Infinity'].includes(value.$double)) return Number(value.$double);
    throw new Refusal('Invalid value marker.');
  }
  return Object.fromEntries(entries.map(([key, item]) => [key, restoreValue(item)]));
}

// Only index regular files. Never follow directory or file symlinks.
async function listFiles(dir, prefix = '') {
  const files = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const key = prefix + entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(dir, key + '/'));
    if (entry.isFile()) files.push(key);
  }
  return files;
}

function parseRecord(line, key) {
  try {
    const { path, data } = JSON.parse(line);
    const parts = path.split('/');
    const id = parts.pop();
    const pattern = patternFor(parts.join('/'));
    if (![1, 3].includes(parts.length) || !pattern || !data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    if (parts.length === 3) safeDocumentId(parts[1]);
    const event = parts[0] === 'weddings' ? (parts[1] ?? id) : undefined;
    const prefix = 'v' + SCHEMA_VERSION + '/';
    if (event ? !key.startsWith(prefix + 'events/' + event + '/')
      : !key.startsWith(prefix + 'business/') || !key.endsWith('/' + parts.at(-1) + '.json.gz')) throw new Error();
    const restored = restoreValue(data);
    // Validate the restored fields against the same allowlist as the writer.
    const clean = sanitizeDocument(pattern, id, restored);
    if (!clean || clean.dropped.length) throw new Error();
    return { path, event, collection: parts.at(-1), data: restored };
  } catch {
    throw new Refusal('Invalid record in ' + key);
  }
}

async function loadCopy({ dir, event }, list, read) {
  const files = new Set(await list(dir));
  const manifests = [...files].filter(key => /^(?:v\d+\/)?runs\/[^/]+\/[^/]+(?:\/manifest)?\.json$/.test(key));
  if (manifests.length !== 1) throw new Refusal('Expected exactly one manifest, found ' + manifests.length);
  let manifest;
  try { manifest = JSON.parse(await read(dir, manifests[0])); }
  catch { throw new Refusal('Cannot read manifest JSON.'); }
  if (manifest?.schemaVersion !== SCHEMA_VERSION) throw new Refusal('Unsupported schema version.');
  if (manifest.complete !== true) throw new Refusal('Incomplete backup.');
  if (!Array.isArray(manifest.files)) throw new Refusal('Invalid manifest files.');
  const records = [], seen = new Set();
  for (const { key, sha256, count } of manifest.files) {
    if (typeof key !== 'string' || key.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\')))
      throw new Refusal('Invalid archive key path.');
    if (!files.delete(key)) throw new Refusal('Missing or duplicate file ' + key);
    let bytes;
    try { bytes = await read(dir, key); }
    catch { throw new Refusal('Cannot read ' + key); }
    if (typeof sha256 !== 'string' || createHash('sha256').update(bytes).digest('hex') !== sha256.toLowerCase())
      throw new Refusal('Checksum mismatch for ' + key);
    let lines;
    try { lines = gunzipSync(bytes).toString('utf8').split('\n'); }
    catch { throw new Refusal('Invalid gzip for ' + key); }
    if (lines.at(-1) === '') lines.pop();
    if (count < 1 || lines.length !== count) throw new Refusal('Line count mismatch for ' + key);
    for (const line of lines) {
      const record = parseRecord(line, key);
      if (seen.has(record.path)) throw new Refusal('Duplicate path ' + record.path);
      seen.add(record.path);
      if (record.event === event) records.push(record);
    }
  }
  return records;
}

async function ask(scope) {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await Promise.race([
      reader.question('Type ' + scope + ' to confirm production restore\n> '),
      new Promise(resolve => reader.once('close', () => resolve(''))),
    ]);
  } finally { reader.close(); }
}

function instant(value) {
  if (typeof value?.seconds === 'number' && typeof value?.nanoseconds === 'number') return `${value.seconds}:${value.nanoseconds}`;
  if (value instanceof Date) return `${Math.floor(value.getTime() / 1000)}:${(value.getTime() % 1000) * 1e6}`;
  if (typeof value === 'string') {
    const millis = Date.parse(value);
    return Number.isFinite(millis) ? `${Math.floor(millis / 1000)}:${(millis % 1000) * 1e6}` : NaN;
  }
  return Number.isFinite(value) ? value : NaN;
}

function checkEvent(snapshot, source, allowMissing, warn) {
  if (!snapshot.exists && allowMissing) return;
  const target = snapshot.data();
  if (!snapshot.exists || target.deleting === true) throw new Refusal('Target event missing or deleting.');
  if (typeof source.ownerUserId !== 'string' || !source.ownerUserId.trim() || source.ownerUserId !== target.ownerUserId)
    throw new Refusal('Event ownerUserId mismatch or missing.');
  if (source.createdAt == null || target.createdAt == null) {
    warn();
  } else if (instant(source.createdAt) !== instant(target.createdAt)) {
    throw new Refusal('Event createdAt mismatch.');
  }
}

async function execute(db, options, records, log, confirm) {
  const { event, project, emulator, apply, overwrite } = options;
  const path = 'weddings/' + event;
  const source = event && records.find(row => row.path === path)?.data;
  if (event && !source) throw new Refusal('Missing event root in copy.');
  const guard = event && db.doc(path);
  let warned = false;
  function warn() {
    if (!warned) log('Warning: missing createdAt, comparing ownerUserId only.');
    warned = true;
  }
  if (guard) checkEvent(await guard.get(), source, emulator, warn);
  const counts = new Map(), pending = [];
  for (let i = 0; i < records.length; i += LIMIT) {
    const chunk = records.slice(i, i + LIMIT);
    const snapshots = await db.getAll(...chunk.map(row => db.doc(row.path)));
    snapshots.forEach((snap, index) => {
      const { collection, data } = chunk[index];
      if (!counts.has(collection)) counts.set(collection, { new: 0, differing: 0, identical: 0 });
      const state = !snap.exists ? 'new' : isDeepStrictEqual(snap.data(), data) ? 'identical' : 'differing';
      counts.get(collection)[state]++;
      if (state === 'new' || (overwrite && state === 'differing')) pending.push({ ref: snap.ref, data, state });
    });
  }
  log(`Dry run for ${emulator ? 'emulator' : 'production'} ${project} / ${event ? 'weddings/' + event : 'business'}`);
  for (const [name, c] of counts) log(`${name} new=${c.new} differing=${c.differing} identical=${c.identical}`);
  log('Planned writes=' + pending.length);
  if (overwrite) log('Emulator overwrite merges differing documents. Sanitized arrays replace entire target arrays.');
  if (!apply) return;
  const scope = event ?? 'business';
  if (!emulator && await confirm(scope) !== scope) throw new Refusal('Production confirmation did not match.');
  for (let i = 0; i < pending.length; i += LIMIT) {
    const batch = pending.slice(i, i + LIMIT);
    await db.runTransaction(async tx => {
      if (guard) {
        const creatingRoot = emulator && batch.some(row => row.ref.path === path && row.state === 'new');
        checkEvent(await tx.get(guard), source, creatingRoot, warn);
      }
      for (const { ref, data, state } of batch) {
        // create enforces nonexistence even if the target changed after preflight.
        if (state === 'new') tx.create(ref, data);
        else tx.set(ref, data, { merge: true });
      }
    });
    log('Committed writes=' + (i + batch.length));
  }
  if (event) log('Reminder: public pages, invitation links and staff access are not restored by this tool and must be rebuilt in the app.');
}

export async function restore(args, {
  env = process.env, db, list = listFiles, read = (dir, key) => readFile(join(dir, key)),
  log = console.log, confirm = ask,
} = {}) {
  if (args.length === 1 && args[0] === '--help') {
    log(`Usage: node scripts/restore-firestore-copy.mjs --dir COPY (--event ID | --business) [--project ID] [--apply] [--overwrite]
Production requires --apply --project ID and typed confirmation. Only missing documents are created.
Set FIRESTORE_EMULATOR_HOST to a loopback address for an emulator dry run. Add --apply to write.
--overwrite is emulator-only. It merges differing documents and replaces whole arrays with sanitized copies.
To review production differences, restore into the emulator and compare by hand.`);
    return;
  }
  const options = optionsFor(args, db ? env : process.env);
  const records = await loadCopy(options, list, read);
  if (db) return execute(db, options, records, log, confirm);
  const app = initializeApp({ projectId: options.project, credential: applicationDefault() });
  try { await execute(getFirestore(app), options, records, log, confirm); }
  finally { await deleteApp(app); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  restore(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Refusal ? error.message : 'Restore failed. Check arguments, directory and Firestore access. Earlier batches may have committed.');
    process.exitCode = 1;
  });
}
