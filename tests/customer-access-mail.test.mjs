import test from 'node:test';
import assert from 'node:assert/strict';
import { createBucketClient } from '../api/_lib/admin-common.js';
import { manageCustomerAccess } from '../api/_lib/customer-access.js';

function fixture({ locked = false, repeat = false } = {}) {
  const session = { admin2faSid: 's', admin2faUntil: Math.floor(Date.now() / 1000) + 500 };
  const account = uid => ({ uid, email: uid + '@example.test' });
  const batches = [], mail = [], calls = [];
  const auth = {
    verifyIdToken: async () => ({ uid: 'staff', ...session }),
    getUser: async uid => account(uid),
    getUsers: async ids => {
      batches.push(ids);
      return { users: ids.map(({ uid }) => account(uid)) };
    }
  };
  const db = { doc: path => ({
    get: async () => ({ exists: path === 'platformAdmins/staff', data: () => ({ enabled: true, ...session }) }),
    set: async () => {}
  }) };
  const owners = ['one', 'two', 'staff', 'ops'];
  if (repeat) owners.push('new');
  const id = 'b-' + 'a'.repeat(32);
  const bucketClient = createBucketClient({
    baseUrl: 'https://bucket.test', getToken: async () => 'token',
    fetchImpl: async (url, init) => {
      calls.push(init.method);
      if (url.endsWith('/owners') && !owners.includes('new')) owners.push(JSON.parse(init.body).uid);
      return Response.json({ owners, name: 'Summer', locked, photoCount: 9876 });
    }
  });
  const env = { ADMIN_UIDS: 'other, ops', ADMIN_SES_ACCESS_KEY_ID: 'id', ADMIN_SES_SECRET_ACCESS_KEY: 'key' };
  const link = overrides => manageCustomerAccess({
    auth, db, token: 'token', action: 'link', userId: 'new', targets: [{ kind: 'bucket', id }],
    bucketClient, env, makeMailer: () => async message => mail.push(message), ...overrides
  });
  return { link, mail, batches, calls };
}

for (const locked of [false, true]) {
  test('separate bilingual alerts only to existing customers, locked=' + locked, async () => {
    const { link, mail, batches } = fixture({ locked });
    assert.equal((await link()).ok, true);
    assert.equal(batches.length, 1);
    assert.deepEqual(mail.map(m => m.to).sort(), ['one@example.test', 'two@example.test']);
    for (const { subject, text } of mail) {
      assert.match(text, /A new owner was added to your album Summer\. They can now see the photos\./);
      assert.match(text, /مالك جديد/);
      assert.doesNotMatch(subject + text, /@|9876|[-–—]/);
    }
  });
}

test('repeat bucket link skips mail', async () => {
  const { link, mail, batches } = fixture({ repeat: true });
  assert.equal((await link()).ok, true);
  assert.deepEqual([mail, batches], [[], []]);
});

test('mail failure logs only a fixed code and does not interrupt other deliveries or linking', async t => {
  const { link, mail } = fixture();
  const log = t.mock.method(console, 'error', () => {});
  const result = await link({ makeMailer: () => async message => {
    if (message.to === 'one@example.test') throw new Error('Summer one@example.test');
    mail.push(message);
  } });
  assert.equal(result.ok, true);
  assert.deepEqual(mail.map(m => m.to), ['two@example.test']);
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [['OWNER_ADDED_MAIL_FAILED']]);
});

test('missing SES configuration skips notification work', async t => {
  const { link, calls, batches, mail } = fixture();
  const log = t.mock.method(console, 'error', () => {});
  assert.equal((await link({ env: {} })).ok, true);
  assert.deepEqual(calls, ['POST']);
  assert.deepEqual([mail, batches, log.mock.callCount()], [[], [], 0]);
});
