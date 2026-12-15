import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { COPY, SKIP, SCHEMA_VERSION, ALLOW_DESPITE_PATTERN, patternFor, sanitizeDocument, safeDocumentId } from '../src/firestore-backup/schema.mjs';
import { encodeEventRecords, encodeRecords, buildManifest, objectKey } from '../src/firestore-backup/archive.mjs';

const forbidden = /token|secret|hash|code|password|signature|capabilit|inviteLink|qrCodeValue|url$|key$/i;
function fixture(schema, dirty) {
  assert.ok(Object.isFrozen(schema));
  const data = {};
  for (const [key, child] of Object.entries(schema)) {
    assert.ok(!forbidden.test(key) || ALLOW_DESPITE_PATTERN.has(key), key);
    if (child === true) data[key] = 'value';
    else if (Array.isArray(child)) data[key] = [fixture(child[0], dirty)];
    else data[key] = fixture(child, dirty);
  }
  if (dirty) data.nestedSecret = 'discard';
  return data;
}

test('all copy patterns retain only approved names at every level', () => {
  assert.equal(SCHEMA_VERSION, 1);
  assert.equal(Object.keys(COPY).length, 21);
  assert.ok(Object.isFrozen(COPY));
  const extra = { inviteLink: 1, token: 2, qrCodeValue: 3, secretX: 4, unknownField: 5 };
  for (const [pattern, schema] of Object.entries(COPY)) {
    assert.equal(patternFor(pattern.replace('*', 'abc')), pattern);
    const input = { ...fixture(schema, true), ...extra };
    const { id, data, dropped } = sanitizeDocument(pattern, 'templateShowcase', input);
    assert.equal(id, 'templateShowcase');
    assert.deepEqual(data, fixture(schema, false));
    for (const name of [...Object.keys(extra), 'nestedSecret']) assert.ok(dropped.includes(name));
  }
});

test('skipped, unknown and unrelated settings never enter the archive', () => {
  assert.equal(Object.keys(SKIP).length, 19);
  for (const name of [...Object.keys(SKIP), 'unknown', 'constructor', '__proto__']) {
    for (const path of [name, 'weddings/abc/' + name]) {
      assert.equal(patternFor(path), null);
      assert.equal(sanitizeDocument(path, 'abc', {}), null);
    }
  }
  assert.equal(sanitizeDocument('siteSettings', 'other', {}), null);
  assert.equal(patternFor('weddings//guests'), null);
});

test('nested maps and lists cannot carry arbitrary data', () => {
  const result = sanitizeDocument('clients/*/quotes', 'q', {
    totals: { totalFils: 1, password: 'x' }, lineItems: [{ quantity: 1, token: 'x' }],
    notes: [{ secret: 1 }]
  });
  assert.deepEqual(result.data, { totals: { totalFils: 1 }, lineItems: [{ quantity: 1 }], notes: [null] });
  assert.deepEqual(result.dropped.sort(), ['notes', 'password', 'token']);
});

test('timestamps normalize and unsupported Firestore values are counted', () => {
  const result = sanitizeDocument('clients', 'a', {
    updatedAt: { toMillis: () => 123 }, createdAt: { seconds: 4, nanoseconds: 500000000 },
    name: { latitude: 1, longitude: 2 }, phone: { path: 'a/b', firestore: {} }
  });
  assert.deepEqual(result.data, { updatedAt: { $ts: 123 }, createdAt: { $ts: 4500 }, name: null, phone: null });
  assert.deepEqual(result.dropped.sort(), ['name', 'phone']);
});

test('document ids are bounded path segments', () => {
  assert.equal(safeDocumentId('a_B-9'), 'a_B-9');
  for (const id of ['../x', '', 'a'.repeat(129), '/', 'a/b', null]) assert.throws(() => safeDocumentId(id));
});

test('gzip NDJSON, compressed digest and sorted manifest', () => {
  const records = [{ id: 'a', data: { name: 'محمد' } }, { id: 'b', data: {} }];
  const { body, count, sha256 } = encodeRecords(records);
  assert.equal(count, 2);
  assert.deepEqual(gunzipSync(body).toString().trimEnd().split('\n').map(JSON.parse), records);
  assert.equal(sha256, createHash('sha256').update(body).digest('hex'));
  const meta = { runId: parts.runId, startedAt: 'start', finishedAt: 'end', reads: 2, readCap: 10 };
  const files = ['b', 'a'].map(key => ({ key, count, sha256 }));
  assert.deepEqual(buildManifest({ ...meta, files: files.map(file => ({ ...file, body })) }),
    { ...meta, schemaVersion: 1, complete: true, files: files.slice().reverse() });
});

const parts = { date: '2026-12-14', runId: 'dfaccc10-63d1-44be-a864-5f689494a993' };
test('keys isolate events and reject invalid segments', () => {
  const suffix = parts.date + '/' + parts.runId;
  for (const eventId of ['a', 'b']) {
    assert.equal(objectKey('events', { ...parts, eventId }), 'v1/events/' + eventId + '/' + suffix + '/data.json.gz');
  }
  assert.equal(objectKey('business', { ...parts, collection: 'clients' }), 'v1/business/' + suffix + '/clients.json.gz');
  assert.equal(objectKey('runs', parts), 'v1/runs/' + suffix + '/manifest.json');
  for (const bad of [{ date: '2026-02-30' }, { date: '2026-1-01' }, { runId: 'abc' }, { eventId: 'a/b' }])
    assert.throws(() => objectKey('events', { ...parts, eventId: 'a', ...bad }));
  assert.throws(() => objectKey('business', { ...parts, collection: '../x' }));
  assert.throws(() => objectKey('unknown', parts));
});

test('reveal state excludes session identifiers', () => {
  const result = sanitizeDocument('weddings/*/genderRevealState', 'state', { lastSessionId: 's', lastResponseId: 'r' });
  assert.deepEqual(result.data, { lastResponseId: 'r' });
  assert.deepEqual(result.dropped, ['lastSessionId']);
});

test('event seating access keeps metadata without credentials', () => {
  const metadata = { role: 'bride', status: 'active', version: 1, createdAt: 1, regeneratedAt: 2, revokedAt: 3, updatedAt: 4 };
  const result = sanitizeDocument(patternFor('weddings/a/seatingAccess'), 'bride', {
    ...metadata, tokenHash: 'x', encryptedToken: 'y', token: 'z'
  });
  assert.deepEqual(result.data, metadata);
});

test('chairs and seating records retain party identities', () => {
  const assignment = { tableId: 't', tableName: 'A', seatNumber: 2, guestId: 'g',
    partyMemberIndex: 1, personKey: 'guest-1', label: 'Guest 1', isMainGuest: false };
  const result = sanitizeDocument('weddings/*/tables', 't', {
    chairs: [{ guestId: 'g', assignment: { ...assignment, extra: 1, token: 'x' } }]
  });
  assert.deepEqual(result.data.chairs, [{ guestId: 'g', assignment }]);
  for (const name of ['seatAssignments', 'seatedPeople']) {
    assert.equal(sanitizeDocument('weddings/*/' + name, 'a~b', assignment).data.personKey, 'guest-1');
  }
});

test('deep arrays stop at depth eight', () => {
  let notes = 'hidden';
  for (let i = 0; i < 10000; i++) notes = [notes];
  const result = sanitizeDocument('clients/*/quotes', 'q', { notes });
  assert.deepEqual(result.dropped, ['notes']);
  assert.deepEqual(result.data.notes, [[[[[[[[null]]]]]]]]);
});

test('only seating ids accept tilde and invalid documents report $id', () => {
  for (const name of ['seatAssignments', 'seatOccupancy', 'seatedPeople', 'tables']) {
    const pattern = 'weddings/*/' + name;
    assert.equal(safeDocumentId('a~b', pattern), 'a~b');
    for (const id of ['.', '..', 'a/b', 'a.b', '~'.repeat(129)]) {
      const dropped = [];
      assert.equal(sanitizeDocument(pattern, id, {}, dropped), null);
      assert.deepEqual(dropped, ['$id']);
    }
  }
  assert.equal(sanitizeDocument('weddings/*/guests', 'a~b', {}), null);
  assert.throws(() => objectKey('events', { ...parts, eventId: 'a~b' }));
});

test('event archives bind every path to the exact wedding', () => {
  const records = [{ path: 'weddings/a' }, { path: 'weddings/a/guests/g' }];
  assert.deepEqual(encodeEventRecords('a', records), encodeRecords(records));
  for (const path of ['weddings/ab', 'weddings/b/guests/g', 'clients/a', undefined]) {
    assert.throws(() => encodeEventRecords('a', [...records, { path }]));
  }
});

test('manifest rejects duplicate keys and malformed entries', () => {
  const file = { key: 'a', count: 1, sha256: 'a'.repeat(64) };
  assert.throws(() => buildManifest({ files: [file, { ...file }] }));
  for (const invalid of [{ key: undefined }, { key: '' }, { count: undefined }, { count: 0 },
    { count: 1.5 }, { sha256: undefined }, { sha256: 'a'.repeat(63) }, { sha256: 'x'.repeat(64) }]) {
    assert.throws(() => buildManifest({ files: [{ ...file, ...invalid }] }));
  }
});
