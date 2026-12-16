import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../src/firestore-backup/handler.mjs';

const env = { BACKUP_BUCKET: 'bucket', FIREBASE_PROJECT_ID: 'demo-backup', BACKUP_SECRET_ARN: 'arn' };
const getSecret = async id => {
  assert.equal(id, 'arn');
  return '{"private_key":"sensitive"}';
};

test('handler parses caps, scopes writes and logs only summary data', async () => {
  for (const [cap, expected] of [[undefined, 25000], ['50000', 40000], ['1234', 1234]]) {
    const logs = [], writes = [];
    const handler = createHandler({
      env: { ...env, BACKUP_READ_CAP: cap }, getSecret, putObject: input => writes.push(input),
      log: data => logs.push(data), randomUUID: () => 'id',
      runBackup: async ({ serviceAccount, projectId, storage, readCap, runId }) => {
        assert.equal(runId, 'id');
        assert.equal(serviceAccount.private_key, 'sensitive');
        assert.equal(projectId, env.FIREBASE_PROJECT_ID);
        assert.equal(readCap, expected);
        await storage.put('v1/key', 'document');
        return { groupCounts: { clients: 1 }, estimate: 2, dropped: serviceAccount };
      },
    });
    await handler();
    assert.deepEqual(writes, [{ Bucket: 'bucket', Key: 'firestore/v1/key', Body: 'document' }]);
    assert.deepEqual(logs, [{ runId: 'id', ok: true, counts: { clients: 1 }, estimate: 2 }]);
  }
});

test('handler fails for alarms without exposing underlying errors', async () => {
  for (const runBackup of [async () => { throw Error('sensitive'); },
    async () => ({ ok: false, reason: 'OVER_BUDGET', estimate: 6000 })]) {
    const logs = [];
    const handler = createHandler({ env, getSecret, runBackup, log: data => logs.push(data) });
    await assert.rejects(handler(), error => !error.message.includes('sensitive'));
    assert.equal(logs[0].ok, false);
    assert.doesNotMatch(JSON.stringify(logs), /sensitive/);
  }
});
