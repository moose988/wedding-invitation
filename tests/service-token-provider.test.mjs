import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceTokenProvider } from '../api/_lib/admin-common.js';

test('cron custom token carries only the demo cleanup claim', async () => {
  const calls = [];
  const getToken = serviceTokenProvider({
    auth: { createCustomToken: async (...args) => { calls.push(args); return 'custom'; } },
    uid: 'operator', apiKey: 'test',
    fetchImpl: async () => ({ ok: true, json: async () => ({ idToken: 'cron' }) }),
  });
  assert.equal(await getToken(), 'cron');
  assert.deepEqual(calls, [['operator', { demoCleanup: true }]]);
});
