import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { harness, jpeg, counterTotals, ADMIN, CUSTOMER } from './helpers.mjs';

const admin = 'admin-token', owner = 'customer-token';
const image = await jpeg(), thumb = await jpeg(60, 40);
function check(r, status = 200, code) {
  assert.equal(r.status, status, JSON.stringify(r.body));
  if (code) assert.equal(r.body.code, code);
  return r.body;
}
async function setup(h = harness()) {
  const id = check(await h.createBucket(), 201).id;
  const call = (method, path, token = admin, body) => h.call(method, '/b/' + id + path, { token, body });
  const guest = async () => check(await call('POST', '/guest', null));
  const grant = (g, pid) => h.upload(g.token, id, pid, image, thumb);
  const commit = (g, pid, uploadId) => call('POST', '/photos/' + pid + '/commit', g.token, { uploadId });
  const upload = async (g, pid) => {
    const { uploadId } = check(await grant(g, pid));
    check(await commit(g, pid, uploadId));
    return uploadId;
  };
  return { id, call, guest, grant, commit, upload, phones: async () => check(await call('GET', '/phones')),
    limit: limit => call('PUT', '/phones/limit', admin, { limit }),
    free: slotId => call('POST', '/phones/free', admin, { slotId }) };
}

test('unlimited phones are counted privately even before setting a limit', async () => {
  const b = await setup(), guests = [];
  for (let i = 0; i < 3; i++) {
    guests.push(await b.guest());
    await b.upload(guests[i], 'p' + i);
  }
  const p = await b.phones();
  assert.equal(p.used, 3);
  assert.equal(p.limit, null);
  assert.equal(p.slots.length, 3);
  for (const g of guests) assert.ok(!JSON.stringify(p).includes(g.contributorId));
  check(await b.limit(2));
  check(await b.grant(await b.guest(), 'p4'), 403, 'PHONE_LIMIT_REACHED');
  assert.deepEqual(check(await b.limit(null)), { limit: null, used: 3 });
});

test('full album admits repeat uploads only', async () => {
  const b = await setup(), a = await b.guest();
  check(await b.limit(2));
  await b.upload(a, 'p1');
  await b.upload(await b.guest(), 'p2');
  check(await b.grant(await b.guest(), 'p3'), 403, 'PHONE_LIMIT_REACHED');
  await b.upload(a, 'p4');
  assert.equal((await b.phones()).used, 2);
});

test('only three concurrent grants take places', async () => {
  const b = await setup(), guests = [];
  check(await b.limit(3));
  for (let i = 0; i < 8; i++) guests.push(await b.guest());
  const results = await Promise.all(guests.map((g, i) => b.grant(g, 'p' + i)));
  assert.equal(results.filter(r => r.status === 200).length, 3);
  for (const r of results.filter(r => r.status !== 200)) check(r, 403, 'PHONE_LIMIT_REACHED');
  assert.equal((await b.phones()).used, 3);
});

test('free blocks pending and new uploads but preserves photos and commit replay', async () => {
  const b = await setup(), a = await b.guest();
  check(await b.limit(2));
  const first = await b.upload(a, 'p1'), slot = (await b.phones()).slots[0];
  await b.upload(await b.guest(), 'p2');
  const pending = check(await b.grant(a, 'p3'));
  assert.equal(check(await b.free(slot.slotId)).used, 1);
  assert.equal(check(await b.free(slot.slotId)).used, 1);
  check(await b.grant(a, 'p4'), 403, 'PHONE_REMOVED');
  check(await b.commit(a, 'p3', pending.uploadId), 403, 'PHONE_REMOVED');
  check(await b.commit(a, 'p1', first));
  assert.deepEqual(check(await b.call('GET', '/photos', a.token)).items.map(p => p.id), ['p1']);
  await b.upload(await b.guest(), 'p5');
});

for (const replace of [false, true]) {
  test('free during commit blocks ' + (replace ? 'replacement' : 'new photo'), async () => {
    const h = harness(), b = await setup(h), g = await b.guest();
    if (replace) await b.upload(g, 'p1');
    const { uploadId } = check(await h.upload(g.token, b.id, 'p1', image, thumb, { replace }));
    const [slot] = (await b.phones()).slots;
    const before = counterTotals(h.dynamo, b.id);
    const original = await h.store.getPhoto(b.id, 'p1');
    const commitPhoto = h.store.commitPhoto;
    h.store.commitPhoto = async args => {
      check(await b.free(slot.slotId));
      return commitPhoto(args);
    };
    check(await b.call('POST', '/photos/p1/commit', g.token, { uploadId, expectedRevision: 1 }), 403, 'PHONE_REMOVED');
    assert.deepEqual(await h.store.getPhoto(b.id, 'p1'), original);
    assert.deepEqual(counterTotals(h.dynamo, b.id), before);
    assert.equal((await b.phones()).used, 0);
  });
}

test('only admins can manage phones while frozen', async () => {
  const b = await setup(), g = await b.guest();
  check(await b.grant(g, 'p1'));
  check(await b.call('POST', '/freeze', admin, { frozen: true }));
  const [slot] = (await b.phones()).slots;
  for (const token of [owner, g.token]) check(await b.call('GET', '/phones', token), 503, 'BUCKET_FROZEN');
  check(await b.limit(1));
  check(await b.free(slot.slotId));
});

test('phone administration checks roles and input', async () => {
  const b = await setup();
  for (const token of [owner, (await b.guest()).token]) {
    check(await b.call('GET', '/phones', token), 403);
    check(await b.call('PUT', '/phones/limit', token, { limit: 1 }), 403);
    check(await b.call('POST', '/phones/free', token, { slotId: randomUUID() }), 403);
  }
  for (const value of [0, 501, 2.5, '3', undefined]) check(await b.limit(value), 400, 'INVALID_REQUEST');
  check(await b.free('bad'), 400);
  check(await b.free(randomUUID()), 404, 'SLOT_NOT_FOUND');
});

test('locked albums allow phone management without photo data', async () => {
  const b = await setup(harness({ verifyOwner: async t => t === owner ? { uid: CUSTOMER, email: 'owner@example.com' } : ADMIN }));
  await b.upload(await b.guest(), 'p1');
  check(await b.call('POST', '/lock', owner, { code: '2468' }));
  check(await b.limit(1));
  const p = await b.phones();
  assert.deepEqual(Object.keys(p).sort(), ['limit', 'slots', 'used']);
  assert.deepEqual(Object.keys(p.slots[0]).sort(), ['claimedAt', 'slotId', 'state']);
  assert.equal(check(await b.free(p.slots[0].slotId)).used, 0);
});

test('slots belong to one bucket', async () => {
  const h = harness(), a = await setup(h), b = await setup(h);
  await a.upload(await a.guest(), 'p1');
  check(await b.free((await a.phones()).slots[0].slotId), 404, 'SLOT_NOT_FOUND');
  assert.equal((await a.phones()).used, 1);
});

test('only admin bucket views include phone counts', async () => {
  const b = await setup(), g = await b.guest();
  check(await b.limit(500));
  const view = check(await b.call('GET', ''));
  assert.equal(view.phoneLimit, 500);
  assert.equal(view.phonesUsed, 0);
  check(await b.call('GET', '', g.token), 403);
  const other = check(await b.call('GET', '', owner));
  assert.ok(!('phoneLimit' in other || 'phonesUsed' in other));
});
