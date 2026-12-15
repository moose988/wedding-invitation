import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { SCHEMA_VERSION, safeDocumentId } from './schema.mjs';

export function encodeRecords(records) {
  const body = gzipSync(records.map(record => JSON.stringify(record) + '\n').join(''));
  return { body, sha256: createHash('sha256').update(body).digest('hex'), count: records.length };
}

export function encodeEventRecords(eventId, records) {
  const root = 'weddings/' + safeDocumentId(eventId);
  for (const { path } of records) {
    if (typeof path !== 'string' || (path !== root && !path.startsWith(root + '/'))) {
      throw new TypeError('Record outside event');
    }
  }
  return encodeRecords(records);
}

export function buildManifest({ runId, startedAt, finishedAt, files, reads, readCap }) {
  const keys = new Set();
  for (const { key, count, sha256 } of files) {
    if (typeof key !== 'string' || !key.trim() || !Number.isInteger(count) || count < 1 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new TypeError('Invalid manifest entry');
    }
    if (keys.has(key)) throw new TypeError('Duplicate manifest key');
    keys.add(key);
  }
  return {
    schemaVersion: SCHEMA_VERSION, runId, startedAt, finishedAt, complete: true, reads, readCap,
    files: files.map(({ key, count, sha256 }) => ({ key, count, sha256 }))
      .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  };
}

export function objectKey(kind, { date, runId, eventId, collection }) {
  safeDocumentId(date);
  safeDocumentId(runId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) {
    throw new TypeError('Invalid archive date');
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(runId)) {
    throw new TypeError('Invalid run UUID');
  }
  const version = 'v' + SCHEMA_VERSION;
  const run = date + '/' + runId;
  switch (kind) {
    case 'events': return version + '/events/' + safeDocumentId(eventId) + '/' + run + '/data.json.gz';
    case 'business': return version + '/business/' + run + '/' + safeDocumentId(collection) + '.json.gz';
    case 'runs': return version + '/runs/' + run + '/manifest.json';
    default: throw new TypeError('Unknown archive kind');
  }
}
