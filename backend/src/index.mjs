import { createRemoteJWKSet, jwtVerify } from 'jose';
import { sessionFromPayload } from './session-claims.mjs';
import { createClients } from './clients.mjs';
import { createFiles } from './files.mjs';
import { createHandler } from './handler.mjs';
import { createPurgeInvoker } from './invoke.mjs';
import { createSesMailer } from './mail.mjs';
import { createStore } from './store.mjs';

const env = process.env, { doc, s3, backupS3 } = createClients(env);
const jwks = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'));
export const handler = createHandler({
  store: createStore({ client: doc, table: env.TABLE_NAME }),
  files: createFiles({ s3, bucket: env.PHOTO_BUCKET, backupS3, backupBucket: env.BACKUP_BUCKET }),
  purgePhotoFiles: createPurgeInvoker({ functionName: env.PHOTO_PURGE_FUNCTION, region: env.AWS_REGION }),
  // The email claim is what an album code's reset link is sent to. Lowercased; null when the account has none.
  verifyOwner: async token => {
    const { payload } = await jwtVerify(token, jwks, { issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`, audience: env.FIREBASE_PROJECT_ID });
    return { uid: payload.sub, ...sessionFromPayload(payload), email: typeof payload.email === 'string' && payload.email ? payload.email.toLowerCase() : null };
  },
  secret: env.GUEST_TOKEN_SECRET,
  adminUids: (env.ADMIN_UIDS || '').split(',').map(s => s.trim()).filter(Boolean),
  // Forgotten album code by email, and owner alerts. Off unless FORGOT_CODE_ENABLED is exactly "true" and RESET_LINK_BASE
  // is a plain https page; the function also needs ses:SendEmail on the MAIL_FROM identity.
  sendMail: createSesMailer({ region: env.SES_REGION || 'eu-north-1', from: env.MAIL_FROM || 'QD Events <no-reply@qdsystems.ae>' }),
  forgotCode: { enabled: env.FORGOT_CODE_ENABLED === 'true', linkBase: env.RESET_LINK_BASE },
});
