#!/usr/bin/env node
// Replace one enabled staff member's backup code. With both local Auth and
// Firestore emulator hosts set and a demo project, run:
//   node scripts/issue-staff-backup-code.mjs --email staff@example.test
// For production unset both emulator hosts, add --apply --project <project-id>
// and type the project ID when asked. Run in a private terminal. Give the
// code to the staff member privately. It appears once and works once.
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { hashBackupCode, makeBackupCode } from '../api/_lib/admin-2fa.js';
import { resolveTarget } from './provision-admins.mjs';

export { resolveTarget };

class Refusal extends Error {}

export function parseCommandLine(args) {
  const { values } = parseArgs({ args, options: {
    email: { type: 'string' }, project: { type: 'string' }, apply: { type: 'boolean', default: false }
  } });
  const email = values.email?.trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Refusal('Provide a valid --email address.');
  return { email, project: values.project?.trim(), apply: values.apply };
}

export async function confirmProduction({ email, project }, input = process.stdin, output = process.stdout) {
  if (!input.isTTY || !output.isTTY) throw new Refusal('Production requires a real terminal for input and output.');
  const reader = createInterface({ input, output });
  try {
    const answer = await new Promise(resolve => {
      reader.once('close', () => resolve(''));
      reader.question(`Replace the backup code for ${email} in production project ${project}?\nType the project ID to confirm: `)
        .then(resolve, () => resolve(''));
    });
    if (answer.trim() !== project) throw new Refusal('Confirmation did not match. Nothing changed.');
  } finally {
    reader.close();
  }
}

async function main() {
  let options, target;
  try {
    options = parseCommandLine(process.argv.slice(2));
    target = resolveTarget(options, process.env);
  } catch (error) {
    throw new Refusal(error.message);
  }
  if (!target.emulator) await confirmProduction(options);
  const app = initializeApp({ projectId: target.projectId, ...(!target.emulator && { credential: applicationDefault() }) });
  try {
    const { uid, disabled } = await getAuth(app).getUserByEmail(options.email);
    if (disabled) throw new Refusal('This account is disabled.');
    const db = getFirestore(app);
    const { code, display } = makeBackupCode();
    const salt = randomBytes(16).toString('hex');
    const hash = await hashBackupCode(code, salt);
    await db.runTransaction(async tx => {
      const admin = await tx.get(db.doc('platformAdmins/' + uid));
      if (admin.data()?.enabled !== true) throw new Refusal('An enabled staff record is required.');
      tx.set(db.doc('adminBackupCodes/' + uid), { salt, hash, createdAt: Date.now() });
    });
    process.stdout.write(`Backup code for ${options.email}: ${display}\nShown once. Hand it over privately.\n`);
  } finally {
    await deleteApp(app);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Refusal ? error.message : 'Backup issuance stopped. Check the account and Firebase connection.');
    process.exitCode = 1;
  });
}
