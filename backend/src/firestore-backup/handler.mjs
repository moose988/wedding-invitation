import { randomUUID as uuid } from 'node:crypto';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { runBackup as backup } from './run.mjs';

async function readSecret(SecretId) {
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const result = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId }));
  return result.SecretString;
}

let s3;
function writeObject(input) {
  s3 ??= new S3Client({});
  return s3.send(new PutObjectCommand(input));
}

export function createHandler({
  env = process.env, fetch = globalThis.fetch, getSecret = readSecret, putObject = writeObject,
  runBackup = backup, randomUUID = uuid, log = console.log, now = Date.now,
} = {}) {
  return async () => {
    const runId = randomUUID();
    let result;
    try {
      const { BACKUP_BUCKET: Bucket, FIREBASE_PROJECT_ID: projectId, BACKUP_SECRET_ARN: arn } = env;
      const cap = Number(env.BACKUP_READ_CAP ?? 25000);
      if (!Bucket || !projectId || !arn || !Number.isSafeInteger(cap) || cap < 1) {
        throw new Error('Invalid configuration');
      }
      const serviceAccount = JSON.parse(await getSecret(arn));
      const storage = { put: (key, Body) => putObject({ Bucket, Key: 'firestore/' + key, Body }) };
      result = await runBackup({
        fetch, projectId, serviceAccount, storage, runId, now, readCap: Math.min(cap, 40000),
      });
    } catch {
      log({ runId, ok: false, reason: 'BACKUP_FAILED' });
      throw new Error('Backup failed');
    }
    if (result.ok === false) {
      const reason = result.reason === 'OVER_BUDGET' ? 'OVER_BUDGET' : 'BACKUP_FAILED';
      log({ runId, ok: false, reason, estimate: result.estimate });
      throw new Error(reason);
    }
    const summary = { runId, ok: true, counts: result.groupCounts, estimate: result.estimate };
    log(summary);
    return summary;
  };
}

export const handler = createHandler();
