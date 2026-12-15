#!/usr/bin/env node
// Break-glass album code reset, for QD support only. It runs with AWS credentials that can write the table; the app has
// no route for it. It removes the album code of one bucket, shows the owners "reset by QD support", writes an audit
// record and clears this bucket's wrong code counters. The owners then set a new code in the app, and that code goes to
// the bucket's owners at that time (admins left out), so the owners list is rebuilt by that set.
//
//   AWS_REGION=<region> AWS_PROFILE=<profile> node scripts/album-lock-support-reset.mjs <stage> <bucketId>            dry run
//   AWS_REGION=<region> AWS_PROFILE=<profile> node scripts/album-lock-support-reset.mjs <stage> <bucketId> --confirm  apply
//
// It never prints the code's hash, a reset link or a full email address. Exit codes: 0 done or nothing to do,
// 1 refused (no such bucket, being deleted, or the code changed meanwhile), 2 bad arguments.
import { pathToFileURL } from 'node:url';
import { validBucketId } from '../src/lib.mjs';
import { maskEmail } from '../src/mail.mjs';
import { lockHolders } from '../src/store.mjs';

const USAGE = 'Usage: node scripts/album-lock-support-reset.mjs <stage> <bucketId> [--confirm]';
const when = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown');

export async function runSupportReset(args, { store, storeFor, print = console.log, now = Date.now, region = process.env.AWS_REGION } = {}) {
  const [stage, bucketId, ...flags] = args;
  if (!stage || !/^[a-z0-9-]{1,40}$/.test(stage) || !validBucketId(bucketId) || flags.some(f => f !== '--confirm')) { print(USAGE); return 2; }
  const confirm = flags.includes('--confirm'), db = store ?? storeFor(stage);
  const meta = await db.getMeta(bucketId, { consistent: true });
  if (!meta) { print(`No bucket ${bucketId} in table pbs-${stage}. Nothing was changed.`); return 1; }
  if (meta.status === 'deleting') { print(`Bucket ${bucketId} is being deleted. Nothing was changed.`); return 1; }
  const lock = meta.lock;
  print('Album code support reset');
  print(`  Table:        pbs-${stage}${region ? ` (${region})` : ''}`);
  print(`  Bucket:       ${bucketId}`);
  print(`  Event:        ${String(meta.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120)}`);
  print(`  Owners now:   ${(meta.owners || []).length}`);
  if (!lock) { print('This bucket has no album code. Nothing to do.'); return 0; }
  print(`  Code set:     ${when(lock.setAt)}, may be used by ${Object.keys(lockHolders(lock)).length} owner(s)`);
  print(`  Reset email:  ${maskEmail(lock.email) ?? 'none'}`);
  print('This will:');
  print('  1. Remove the album code. Owners see "reset by QD support" and can set a new code, which goes to the owners listed then.');
  print('  2. Clear this bucket\'s wrong code counters (per account and bucket wide). Daily budgets across buckets stay.');
  print('  3. Write an audit record (LOCKAUDIT) on the bucket.');
  if (!confirm) { print('Dry run. Nothing was changed. Run again with --confirm to apply.'); return 0; }
  const stamp = now();
  try { await db.supportResetLock(bucketId, { version: lock.version, stamp }); }
  catch (error) {
    if (!error.conflict) throw error;
    print('The album code changed (or the bucket started deleting) since it was read. Nothing was changed. Run again to see the new state.');
    return 1;
  }
  const cleared = await db.clearLockCounters(bucketId);
  print(`Done at ${when(stamp)}. Code removed, notice set, audit written, ${cleared} per account counter(s) and the bucket ceiling cleared.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [{ DynamoDBClient }, { DynamoDBDocumentClient }, { createStore }] = await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/lib-dynamodb'), import('../src/store.mjs')]);
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const code = await runSupportReset(process.argv.slice(2), { storeFor: stage => createStore({ client, table: `pbs-${stage}` }) })
    .catch(error => { console.error(`Failed: ${error.name}. Nothing may have changed; run the dry run again to check.`); return 1; });
  process.exit(code);
}
