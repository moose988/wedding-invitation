import { AdminError, bearerFrom, readBody } from './_lib/admin-common.js';
import { AccountPasswordError, setOwnPassword } from './_lib/account-password.js';
import { adminServices } from './_lib/firebase-admin-app.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
  try {
    const token = bearerFrom(req);
    const body = readBody(req);
    const { auth, db } = adminServices();
    return res.status(200).json(await setOwnPassword({ auth, db, token, password: body.password }));
  } catch (error) {
    if (error instanceof AdminError && error.code === 'NOT_CONFIGURED') return res.status(503).json({ code: 'NOT_CONFIGURED' });
    if (error instanceof AccountPasswordError || error instanceof AdminError) return res.status(error.status).json({ error: error.message, code: error.code });
    console.error('Account password failed:', error?.code || error?.name);
    return res.status(500).json({ error: 'The operation could not be completed. Please retry.', code: 'INTERNAL' });
  }
}
