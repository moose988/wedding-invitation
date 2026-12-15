#!/usr/bin/env node
// Break-glass album code reset, for QD support only. It runs with AWS credentials that can write the table; the app has
// no route for it. It removes the album code of one bucket, shows the owners "reset by QD support", writes an audit
// record and clears this bucket's wrong code counters. The owners then set a new code in the app, and that code goes to
// the bucket's owners at that time (admins left out), so the owners list is rebuilt by that set.
//
//   npm run support-reset -- <bucketId>              dry run (defaults: eu-north-1, stage shared; see README)
//   AWS_REGION=<region> AWS_PROFILE=<profile> node scripts/album-lock-support-reset.mjs <stage> <bucketId>            dry run
//   AWS_REGION=<region> AWS_PROFILE=<profile> node scripts/album-lock-support-reset.mjs <stage> <bucketId> --confirm  apply
//
// It never prints the code's hash, a reset link or a full email address. Exit codes: 0 done or nothing to do,
// 1 refused or failed (it says exactly what was and was not changed; rerunning with --confirm finishes a half done run),
// 2 bad arguments.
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
  // Counters are cleared even with no code, so a run that removed the code and then failed can be finished by a rerun.
  const clear = async done => {
    try { const n = await db.clearLockCounters(bucketId); print(`${done} ${n} per account counter(s) and the bucket ceiling cleared.`); return 0; }
    catch (error) { print(`${done} But the wrong code counters were not cleared (${error.name}). Run the same command again with --confirm to finish.`); return 1; }
  };
  if (!lock) {
    if (!confirm) { print('This bucket has no album code. Dry run: with --confirm its wrong code counters would be cleared.'); return 0; }
    return clear('This bucket has no album code, so the code was not touched.');
  }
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
    // One transaction: it either fully landed or did not. A lost answer after it landed shows on a rerun as "no album code".
    if (error.conflict) print('The album code changed (or the bucket started deleting) since it was read. Nothing was changed. Run again to see the new state.');
    else print(`The reset failed (${error.name}). Nothing was changed, unless the answer was lost after the write: run the dry run again to check.`);
    return 1;
  }
  return clear(`Done at ${when(stamp)}. The code was removed, the notice set and the audit record written.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [{ DynamoDBClient }, { DynamoDBDocumentClient }, { createStore }] = await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/lib-dynamodb'), import('../src/store.mjs')]);
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const code = await runSupportReset(process.argv.slice(2), { storeFor: stage => createStore({ client, table: `pbs-${stage}` }) })
    .catch(error => { console.error(`Failed while reading the bucket (${error.name}). Nothing was changed.`); return 1; });
  process.exit(code);
}
