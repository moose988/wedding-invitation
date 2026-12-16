import { createHash, randomUUID } from 'node:crypto';
import { COPY, patternFor, sanitizeDocument } from './schema.mjs';
import { buildManifest, encodeEventRecords, encodeRecords, objectKey } from './archive.mjs';
import { accessToken, BudgetError, createBudget, countGroup, readGroup } from './reader.mjs';

const groups = new Set(Object.keys(COPY).map(pattern => pattern.split('/').at(-1)));

export async function runBackup({
  fetch, serviceAccount, projectId, storage, readCap, now = Date.now, runId = randomUUID(), dryRun = false,
}) {
  try {
    const startedAt = new Date(now()).toISOString();
    const run = { date: startedAt.slice(0, 10), runId };
    const budget = createBudget(readCap);
    const token = await accessToken({ fetch, serviceAccount, now });
    const groupCounts = {};
    let estimate = groups.size;
    let preflightReads = 0;
    for (const collectionId of groups) {
      const count = await countGroup({ fetch, token, projectId, collectionId });
      groupCounts[collectionId] = count;
      estimate += count;
      preflightReads += Math.max(1, Math.ceil(count / 1000));
    }
    if (estimate > budget.cap - preflightReads) {
      return { ok: false, reason: 'OVER_BUDGET', estimate, cap: budget.cap };
    }
    budget.use(preflightReads);

    const events = new Map();
    const business = new Map();
    const counts = {};
    const dropped = {};
    for (const collectionId of groups) {
      for await (const { path, id, data } of readGroup({ fetch, token, projectId, collectionId, budget })) {
        const pattern = patternFor(path.slice(0, path.lastIndexOf('/')));
        if (!pattern) continue;
        const names = [];
        const clean = sanitizeDocument(pattern, id, data, names);
        if (names.length) {
          const fields = new Map(Object.entries(dropped[pattern] ?? {}));
          for (const name of names) fields.set(name, (fields.get(name) ?? 0) + 1);
          dropped[pattern] = Object.fromEntries(fields);
        }
        if (!clean) continue;
        counts[pattern] = (counts[pattern] ?? 0) + 1;
        const [root, eventId] = path.split('/');
        const files = root === 'weddings' ? events : business;
        const key = root === 'weddings' ? eventId : collectionId;
        if (!files.has(key)) files.set(key, []);
        if (!dryRun) files.get(key).push({ path, pattern, id, data: clean.data });
      }
    }

    const reads = budget.used;
    if (dryRun) return { dryRun, reads, events: events.size, counts, dropped };

    const files = [];
    async function put(key, { body, sha256, count }) {
      await storage.put(key, body, sha256);
      files.push({ key, count, sha256 });
    }
    for (const [eventId, records] of events) {
      await put(objectKey('events', { ...run, eventId }), encodeEventRecords(eventId, records));
    }
    for (const [collection, records] of business) {
      await put(objectKey('business', { ...run, collection }), encodeRecords(records));
    }
    const manifest = buildManifest({
      runId, startedAt, finishedAt: new Date(now()).toISOString(), files, reads, readCap,
    });
    const body = Buffer.from(JSON.stringify({ ...manifest, groupCounts, estimate }));
    await storage.put(objectKey('runs', run), body, createHash('sha256').update(body).digest('hex'));
    return { runId, reads, files: files.length, dropped, groupCounts, estimate };
  } catch (error) {
    if (error instanceof BudgetError) throw new BudgetError('Read budget failed');
    throw new Error('Backup failed');
  }
}
