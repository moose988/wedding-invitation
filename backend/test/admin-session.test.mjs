import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, ADMIN, CUSTOMER } from './helpers.mjs';

const clock = () => 1700000000000;
const until = clock() / 1000 + 60;
const session = { sid: 'staff', until };
const cleanup = { uid: ADMIN, demoCleanup: true };
function setup(identity) {
  return harness({ clock, verifyOwner: async token => token === 'admin-token' ? { uid: ADMIN, session } : identity });
}
function check(r, status, code) {
  assert.equal(r.status, status, JSON.stringify(r.body));
  if (code) assert.equal(r.body.code, code);
  return r.body;
}

test('verified claims retain only typed values', async () => {
  const { sessionFromPayload } = await import('../src/session-claims.mjs');
  assert.deepEqual(sessionFromPayload({ admin2faSid: 'staff', admin2faUntil: until, demoCleanup: true }), { session, demoCleanup: true });
  for (const payload of [{}, { admin2faSid: 1, admin2faUntil: '123', demoCleanup: 'true' }]) {
    assert.deepEqual(sessionFromPayload(payload), { session: { sid: null, until: null }, demoCleanup: false });
  }
});

test('live staff can manage phones and ordinary owners still have access', async () => {
  const h = setup(CUSTOMER);
  const { id } = check(await h.createBucket(), 201);
  check(await h.call('GET', '/b/' + id + '/phones', { token: 'admin-token' }), 200);
  check(await h.call('GET', '/b/' + id, { token: 'owner' }), 200);
});

test('listed staff need a current session even on their own bucket', async () => {
  for (const identity of [ADMIN, { uid: ADMIN }, ...[
    { sid: '', until }, { sid: 1, until }, { sid: 's', until: String(until) },
    { sid: 's', until: until + 0.5 }, { sid: 's', until: until - 60 }, { sid: 's', until: until - 61 },
  ].map(session => ({ uid: ADMIN, session }))]) {
    const h = setup(identity);
    const { id } = check(await h.createBucket({ owners: [ADMIN] }), 201);
    for (const suffix of ['', '/phones']) {
      check(await h.call('GET', '/b/' + id + suffix, { token: 'staff' }), 401, 'TWO_STEP_REQUIRED');
    }
  }
});

test('unlisted cleanup tokens cannot access owner routes even for their own bucket', async () => {
  const h = setup({ uid: CUSTOMER, demoCleanup: true });
  const { id } = check(await h.createBucket({ owners: [CUSTOMER] }), 201);
  for (const path of ['/owner/list', '/b/' + id])
    check(await h.call('GET', path, { token: 'cron' }), 401, 'UNAUTHENTICATED');
});

test('cleanup takes precedence over a live staff session', async () => {
  check(await setup({ ...cleanup, session }).call('GET', '/admin/trash', { token: 'cron' }), 403, 'ADMIN_ONLY');
});

test('cleanup lists only ownership and expiry data and can delete demo buckets and event files', async () => {
  const h = setup(cleanup), token = 'cron';
  const { id } = check(await h.createBucket({ demo: true, gb: undefined }), 201);
  const { items } = check(await h.call('GET', '/owner/list', { token, query: { uid: CUSTOMER, limit: '50' } }), 200);
  assert.deepEqual(items, [{ id, demo: true, expiresAt: (await h.store.getMeta(id)).expiresAt }]);
  check(await h.call('DELETE', '/events/demo-event', { token }), 204);
  check(await h.call('DELETE', '/b/' + id, { token, query: { confirm: id } }), 202);
});

test('public song and bucket reads ignore Bearer credentials', async () => {
  const h = harness({ clock, verifyOwner: async token => {
    if (token === 'admin-token') return { uid: ADMIN, session };
    if (token === 'staff') return ADMIN;
    if (token === 'cron') return cleanup;
    throw new Error('invalid token');
  } });
  const { id } = check(await h.createBucket(), 201);
  for (const path of ['/events/demo-event/song', '/b/' + id + '/public']) {
    const baseline = await h.call('GET', path, { token: null });
    for (const token of ['staff', 'junk', 'cron']) {
      const result = await h.call('GET', path, { token });
      assert.equal(result.status, baseline.status);
      assert.deepEqual(result.body, baseline.body);
    }
  }
});

test('cleanup cannot delete a song directly', async () => {
  check(await setup(cleanup).call('DELETE', '/events/demo-event/song', { token: 'cron' }), 403, 'ADMIN_ONLY');
});

test('cleanup cannot use other protected routes or delete real bucket data', async () => {
  const h = setup(cleanup);
  const { id } = check(await h.createBucket({ owners: [ADMIN] }), 201);
  const b = '/b/' + id;
  for (const [method, path] of [
    ['GET', '/owner/list'], ['GET', b + '/photos'], ['GET', b + '/photos/p1/url'],
    ['PATCH', b], ['POST', b + '/owners'], ['POST', b + '/uploads'],
    ['DELETE', b], ['DELETE', '/events/' + id], ['GET', '/admin/trash'],
  ]) check(await h.call(method, path, { token: 'cron', query: { confirm: id } }), 403, 'ADMIN_ONLY');
});
