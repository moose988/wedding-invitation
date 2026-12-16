import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Timestamp } from 'firebase-admin/firestore';
import { buildManifest, encodeRecords, objectKey } from '../backend/src/firestore-backup/archive.mjs';
import { sanitizeDocument } from '../backend/src/firestore-backup/schema.mjs';
import { decodeValue } from '../backend/src/firestore-backup/reader.mjs';
import { restore, restoreValue } from '../scripts/restore-firestore-copy.mjs';

const run = { date: '2026-12-14', runId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' };
const manifestKey = objectKey('runs', run);
const event = ['--event', 'w'];
const prod = ['--apply', '--project', 'live'];
const record = (path, data = { name: 'PRIVATE' }) => ({ path, data });
const root = record('weddings/w', { eventTitle: 'PRIVATE', ownerUserId: 'owner', createdAt: { $ts: 123 } });
const clients = ['a','b','c'].map(id => record('clients/' + id));

function fixture(rows = clients, extra = {}, eventRoot = root) {
  const files = new Map();
  const entries = [];
  function add(key, records) {
    const { body, count, sha256 } = encodeRecords(records);
    files.set(key, body);
    entries.push({ key, count, sha256 });
  }
  add(objectKey('business', { ...run, collection: 'clients' }), rows);
  add(objectKey('events', { ...run, eventId: 'w' }), [...(eventRoot ? [eventRoot] : []), record('weddings/w/guests/g', { fullName: 'PRIVATE' })]);
  add(objectKey('events', { ...run, eventId: 'other' }), [record('weddings/other', {})]);
  for (const [collection, records] of Object.entries(extra)) {
    add(objectKey('business', { ...run, collection }), records);
  }
  const manifest = buildManifest({ ...run, files: entries });
  files.set(manifestKey, manifest);
  const docs = new Map([['clients/b', { name: 'OLD' }], ['clients/c', clients[2].data]]);
  const logs = [], batches = [];
  const snapshot = ref => ({ ref, exists: docs.has(ref.path), data: () => docs.get(ref.path) });
  const db = {
    doc: path => ({ path, get: async () => snapshot({ path }) }),
    getAll: async (...refs) => refs.map(snapshot),
    async runTransaction(fn) {
      const writes = [];
      await fn({
        get: async ref => snapshot(ref),
        create(ref, data) {
          if (docs.has(ref.path)) throw new Error('Already exists: ' + ref.path);
          writes.push([ref.path, data, 'create']);
        },
        set(ref, data, options) {
          assert.deepEqual(options, { merge: true });
          writes.push([ref.path, data, 'set']);
        },
      });
      assert.ok(logs.join(' ').includes('Dry run'));
      batches.push(writes);
      for (const [path, data] of writes) docs.set(path, { ...docs.get(path), ...data });
    },
  };
  const execute = (args, overrides = {}) => restore(['--dir', 'copy', ...args], {
    db, env: { FIRESTORE_EMULATOR_HOST: 'localhost:8080' },
    list: async () => [...files.keys()],
    read: async (_, key) => key === manifestKey ? Buffer.from(JSON.stringify(manifest)) : files.get(key),
    log: line => logs.push(line), confirm: async () => '', ...overrides,
  });
  return { execute, files, manifest, docs, batches, logs };
}

for (const [name, change, expected] of [
  ['missing manifest', f => f.files.delete(manifestKey), /manifest/i],
  ['two manifests', f => f.files.set('runs/2026-12-14/second.json', {}), /manifest/i],
  ['schema', f => f.manifest.schemaVersion++, /schema/i],
  ['incomplete', f => f.manifest.complete = false, /complete/i],
  ['missing file', f => f.files.delete(f.manifest.files.at(-1).key), /missing/i],
  ['invalid gzip', f => {
    const entry = f.manifest.files.at(-1);
    const bytes = Buffer.from('PRIVATE');
    f.files.set(entry.key, bytes);
    entry.sha256 = createHash('sha256').update(bytes).digest('hex');
  }, /gzip/i],
  ['checksum', f => f.manifest.files.at(-1).sha256 = '0'.repeat(64), /checksum/i],
  ['count', f => f.manifest.files.at(-1).count++, /count/i],
  ['traversal', f => f.manifest.files[0].key = '../escape', /path|key/i],
]) test(name + ' prevents all writes even for damage outside scope', async () => {
  const f = fixture();
  f.docs.set('clients/b', { name: 'OLD', targetOnly: 'keep me' });
  change(f);
  await assert.rejects(f.execute(['--business', '--apply']), expected);
  assert.equal(f.batches.length, 0);
});

test('help explains production and emulator write limits', async () => {
  const logs = [];
  await restore(['--help'], { log: line => logs.push(line) });
  assert.match(logs.join(' '), /Only missing documents are created[\s\S]*--overwrite is emulator-only/);
});

test('exclusive scope and safe targets', async () => {
  const f = fixture();
  for (const args of [[], [...event, '--business'], ['--event','a/b']]) await assert.rejects(f.execute(args));
  for (const args of [[], ['--apply'], ['--project','live']])
    await assert.rejects(f.execute([...event, ...args], { env: {} }), /--apply.*--project/);
  await assert.rejects(f.execute([...event, ...prod]), /demo-/);
  await assert.rejects(f.execute(event, { env: { FIRESTORE_EMULATOR_HOST: 'remote:80' } }), /loopback/);
  assert.equal(f.batches.length, 0);
});

test('production refuses --overwrite before confirmation or writes', async () => {
  const f = fixture();
  await assert.rejects(f.execute(['--business', ...prod, '--overwrite'], {
    env: {}, confirm: async () => assert.fail('Unexpected confirmation'),
  }), /--overwrite.*restore into the emulator and compare by hand/i);
  assert.equal(f.batches.length, 0);
});

test('a document created after the dry run prevents the entire batch from committing', async () => {
  const f = fixture();
  f.docs.delete('clients/b');
  await assert.rejects(f.execute(['--business', ...prod], {
    env: {},
    confirm: async () => {
      assert.match(f.logs.join(' '), /Planned writes=2/);
      f.docs.set('clients/b', { name: 'CONCURRENT' });
      return 'business';
    },
  }), /Already exists: clients\/b/);
  assert.equal(f.batches.length, 0);
  assert.equal(f.docs.has('clients/a'), false);
  assert.deepEqual(f.docs.get('clients/b'), { name: 'CONCURRENT' });
});

test('production checks live event before and after confirmation', async () => {
  const f = fixture();
  const apply = confirm => f.execute([...event, ...prod], { env: {}, confirm });
  for (const state of [null, { deleting: true }]) {
    if (state) f.docs.set(root.path, state);
    await assert.rejects(apply(async () => 'w'), { message: 'Target event missing or deleting.' });
  }
  f.docs.set(root.path, { ownerUserId: 'owner' });
  await assert.rejects(apply(async () => 'business'), /confirmation/i);
  await assert.rejects(apply(async () => { f.docs.delete(root.path); return 'w'; }), { message: 'Target event missing or deleting.' });
  assert.equal(f.batches.length, 0);
  f.docs.set(root.path, { ownerUserId: 'owner' });
  await apply(async () => 'w');
  assert.deepEqual(f.batches.flat().map(([path]) => path), ['weddings/w/guests/g']);
});

const matching = { ownerUserId: 'owner', createdAt: Timestamp.fromMillis(123) };

test('event createdAt mismatch below one millisecond refuses', async () => {
  const f = fixture();
  f.docs.set(root.path, { ...matching, createdAt: new Timestamp(0, 123000001) });
  await assert.rejects(f.execute([...event, ...prod], { env: {} }), { message: 'Event createdAt mismatch.' });
  assert.equal(f.batches.length, 0);
});

for (const [change, reason] of [
  [{ ownerUserId: 'other' }, /ownerUserId/],
  [{ createdAt: Timestamp.fromMillis(124) }, /createdAt/],
]) test('event identity mismatch refuses before confirmation or writes ' + reason, async () => {
  const f = fixture();
  f.docs.set(root.path, { ...matching, ...change });
  await assert.rejects(f.execute([...event, ...prod], {
    env: {}, confirm: async () => assert.fail('Unexpected confirmation'),
  }), reason);
  await assert.rejects(f.execute([...event, '--apply', '--overwrite']), reason);
  assert.equal(f.batches.length, 0);
});

test('event restore accepts the same instant and warns only for missing dates', async () => {
  for (const createdAt of [matching.createdAt, '1970-01-01T00:00:00.123Z', null]) {
    const f = fixture();
    f.docs.set(root.path, { ...matching, createdAt });
    await f.execute([...event, ...prod], { env: {}, confirm: async () => 'w' });
    assert.equal(f.logs.filter(line => /warning.*createdAt/i.test(line)).length, createdAt === null ? 1 : 0);
    assert.ok(f.docs.has('weddings/w/guests/g'));
  }
});

test('event copy must contain its root even in an empty emulator', async () => {
  const f = fixture(clients, {}, null);
  await assert.rejects(f.execute([...event, '--apply']), { message: 'Missing event root in copy.' });
  assert.equal(f.batches.length, 0);
});

test('transaction refuses a replacement event after confirmation', async () => {
  const f = fixture();
  f.docs.set(root.path, matching);
  await assert.rejects(f.execute([...event, ...prod], {
    env: {}, confirm: async () => {
      f.docs.set(root.path, { ...matching, createdAt: Timestamp.fromMillis(999) });
      return 'w';
    },
  }), /createdAt/);
  assert.equal(f.batches.length, 0);
});

test('dry run, production confirmation, create only and explicit overwrite', async () => {
  const f = fixture();
  f.docs.set('clients/b', { name: 'OLD', targetOnly: 'keep me' });
  await f.execute(['--business']);
  assert.equal(f.batches.length, 0);
  assert.match(f.logs.join(' '), /clients.*new=1 differing=1 identical=1/);
  const apply = answer => f.execute(['--business', ...prod], { env: {}, confirm: async () => answer });
  await assert.rejects(apply('w'), /confirmation/i);
  await apply('business');
  assert.deepEqual(f.batches[0], [['clients/a', clients[0].data, 'create']]);
  await f.execute(['--business', '--apply', '--overwrite']);
  assert.deepEqual(f.batches[1], [['clients/b', clients[1].data, 'set']]);
  assert.deepEqual(f.docs.get('clients/b'), { ...clients[1].data, targetOnly: 'keep me' });
  assert.doesNotMatch(f.logs.join(' '), /PRIVATE|OLD/);
});

test('emulator may restore missing event, only selected paths and reminder', async () => {
  const f = fixture();
  await f.execute([...event, '--apply']);
  assert.deepEqual(f.batches.flat().map(([path]) => path), [root.path, 'weddings/w/guests/g']);
  assert.match(f.logs.join(' '), /public pages.*invitation links.*staff access/i);
  assert.doesNotMatch(f.logs.join(' '), /PRIVATE/);
});

test('bounded batches', async () => {
  const f = fixture(Array.from({ length: 901 }, (_, i) => record('clients/' + i)));
  await f.execute(['--business', '--apply']);
  assert.deepEqual(f.batches.map(batch => batch.length), [450,450,1]);
});

test('reader through sanitizer and JSON back to Firestore', () => {
  const values = [{ nullValue: null }, { stringValue: 's' }, { booleanValue: false },
    { integerValue: '42' }, { integerValue: '9007199254740993' }, { doubleValue: 1.25 },
    ...['NaN','Infinity','-Infinity'].map(doubleValue => ({ doubleValue })),
    { timestampValue: '1969-12-31T23:59:59.123Z' }, { bytesValue: '' }, { referenceValue: 'x' }, { geoPointValue: {} }];
  const chairs = decodeValue({ arrayValue: { values: [{ mapValue: { fields: {
    notes: { arrayValue: { values } }, assignment: { mapValue: { fields: { label: { stringValue: 'x' } } } },
  } } }] } });
  const { data } = sanitizeDocument('weddings/*/tables', 't', { chairs });
  assert.deepEqual(restoreValue(JSON.parse(JSON.stringify(data))), { chairs: [{
    notes: [null,'s',false,42,'9007199254740993',1.25,NaN,Infinity,-Infinity,Timestamp.fromMillis(-877),null,null,null],
    assignment: { label: 'x' },
  }] });
});

test('business includes nested groups and compares decoded values', async () => {
  const f = fixture(clients, {
    quotes: [record('clients/b/quotes/q', { createdAt: { $ts: 123 }, totals: { vatFils: { $double: 'NaN' } } })],
    notes: [record('clients/b/notes/n', { text: 'PRIVATE' })],
    weddingAccess: [record('users/u/weddingAccess/w', { weddingId: 'w' })],
  });
  f.docs.set('clients/b/quotes/q', { createdAt: Timestamp.fromMillis(123), totals: { vatFils: NaN } });
  await f.execute(['--business', '--apply']);
  assert.match(f.logs.join(' '), /quotes new=0 differing=0 identical=1/);
  assert.deepEqual(f.batches.flat().map(([path]) => path), ['clients/a', 'clients/b/notes/n', 'users/u/weddingAccess/w']);
  assert.doesNotMatch(f.logs.join(' '), /PRIVATE/);
});

const lost = ['--lost-events'];
test('lost events dry run and apply leave existing events and business data untouched', async () => {
  const f = fixture();
  f.docs.set('weddings/other', { eventTitle: 'LIVE' });
  await f.execute(lost);
  assert.equal(f.batches.length, 0);
  assert.match(f.logs.join(' '), /other skip: exists.*w restore records=2.*restore=1 skip=1 Planned writes=2/);
  await f.execute([...lost, '--apply']);
  assert.deepEqual(f.batches.flat(), [
    ['weddings/w/guests/g', { fullName: 'PRIVATE' }, 'create'],
    [root.path, restoreValue(root.data), 'create'],
  ]);
  assert.deepEqual(f.docs.get('weddings/other'), { eventTitle: 'LIVE' });
  await f.execute([...lost, '--apply']);
  assert.equal(f.batches.length, 1);
  assert.match(f.logs.join(' '), /public pages.*invitation links.*staff access/);
  assert.doesNotMatch(f.logs.join(' '), /PRIVATE|LIVE|owner|fullName|eventTitle/);
});

test('lost events exclude intentional deletions regardless of age and deleting copy roots', async () => {
  const f = fixture(clients, {}, record(root.path, { ...root.data, deleting: true }));
  f.docs.set('deletedEvents/other', { eventId: 'other', deletedAt: Timestamp.fromMillis(0) });
  await f.execute([...lost, '--apply']);
  assert.match(f.logs.join(' '), /other skip: deleted on purpose.*w skip: was being deleted.*Planned writes=0/);
  assert.equal(f.batches.length, 0);
});

for (const path of [root.path, 'deletedEvents/w']) test('lost events recheck ' + path + ' after confirmation', async () => {
  const f = fixture();
  f.docs.set('weddings/other', {});
  await assert.rejects(f.execute([...lost, ...prod], {
    env: {}, confirm: async scope => {
      assert.equal(scope, 'lost events');
      assert.match(f.logs.join(' '), /Planned writes=2/);
      f.docs.set(path, { eventId: 'w' });
      return scope;
    },
  }), /w batch refused/);
  assert.equal(f.batches.length, 0);
  assert.equal(f.docs.has('weddings/w/guests/g'), false);
});

test('lost events require exclusive create-only scope and exact production confirmation', async () => {
  const f = fixture();
  for (const args of [event, ['--business'], ['--overwrite']])
    await assert.rejects(f.execute([...lost, ...args, '--apply']), /--lost-events/);
  for (const args of [[], ['--apply'], ['--project', 'live']])
    await assert.rejects(f.execute([...lost, ...args], { env: {} }), /--apply.*--project/);
  await assert.rejects(f.execute([...lost, ...prod], { env: {}, confirm: async () => 'lost-events' }), /confirmation/);
  assert.equal(f.batches.length, 0);
  await f.execute([...lost, ...prod], { env: {}, confirm: async () => 'lost events' });
  assert.ok(f.docs.has(root.path));
});

test('lost events publish the root last across batches and never replace surviving children', async () => {
  const f = fixture();
  f.docs.set('weddings/other', {});
  const entry = f.manifest.files.find(file => file.key.includes('/events/w/'));
  const children = Array.from({ length: 451 }, (_, i) => record('weddings/w/guests/' + i, { fullName: 'PRIVATE' }));
  const { body, count, sha256 } = encodeRecords([root, ...children]);
  Object.assign(entry, { count, sha256 });
  f.files.set(entry.key, body);
  f.docs.set(children[1].path, { fullName: 'LIVE' });
  await assert.rejects(f.execute([...lost, '--apply']), /Already exists/);
  assert.equal(f.batches.length, 0);
  assert.deepEqual(f.docs.get(children[1].path), { fullName: 'LIVE' });
  f.docs.delete(children[1].path);
  await f.execute([...lost, '--apply']);
  assert.deepEqual(f.batches.map(batch => batch.length), [450, 2]);
  assert.equal(f.batches[1].at(-1)[0], root.path);
});
