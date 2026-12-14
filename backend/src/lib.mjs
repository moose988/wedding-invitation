import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// Per-photo limits. Bucket sizes live in sizes.mjs.
export const LIMITS = Object.freeze({
  fileBytes: 20 * 1024 * 1024,
  thumbBytes: 300 * 1024,
  pixels: 40_000_000,
  edge: 2560,
  guestTokenSeconds: 120 * 24 * 3600,
  headerProbeBytes: 128 * 1024, // first ranged read of an upload; enough for every browser-made JPEG
  headerMaxBytes: 1024 * 1024, // one retry with this much for JPEGs with long metadata; beyond it the upload is refused
  tailBytes: 64, // last bytes read to find the end-of-image marker
  pageDefault: 100,
  pageMax: 200,
  maxOwners: 20,
});

export class HttpError extends Error {
  constructor(status, message, code = 'ERROR', retryAfter) { super(message); this.status = status; this.code = code; this.retryAfter = retryAfter; }
}

const b64 = buffer => Buffer.from(buffer).toString('base64url');

export function signGuestToken(secret, bucketId, contributorId, now = Date.now()) {
  const body = b64(JSON.stringify({ b: bucketId, c: contributorId, exp: Math.floor(now / 1000) + LIMITS.guestTokenSeconds }));
  return `g.${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

export function verifyGuestToken(secret, token, now = Date.now()) {
  const [prefix, body, signature] = String(token).split('.');
  if (prefix !== 'g' || !body || !signature) return null;
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (typeof claims.b !== 'string' || typeof claims.c !== 'string' || claims.exp * 1000 < now) return null;
    return { bucketId: claims.b, contributorId: claims.c };
  } catch { return null; }
}

// Album lock: a 4-digit code an owner puts on the album. Only its scrypt hash is stored. N = 2^15 with r = 8 needs 32 MiB,
// which is at Node's default maxmem, so maxmem is raised. About 60 ms on a laptop core, a few times that on a 512 MB Lambda.
// Tries are counted per bucket and account (maxTries, then a lockout), per account across all buckets (dailyFailures
// wrong codes in any rolling 24 hours), and per bucket from every account but the one that set the code (sharedFailures).
// A refusal caused only by tries started within freshMs may still be given back, so it answers busy instead.
export const LOCK = Object.freeze({ maxTries: 5, lockoutMs: 15 * 60 * 1000, lockoutCapMs: 24 * 3600 * 1000, unlockMs: 60 * 60 * 1000, dailyFailures: 20, sharedFailures: 10, freshMs: 10 * 1000, dayMs: 24 * 3600 * 1000, N: 2 ** 15, r: 8, p: 1, keyLength: 32 });
export const validCode = value => typeof value === 'string' && /^[0-9]{4}$/.test(value);
// 15 minutes, doubling with every lockout in a row, at most a day.
export const lockoutMs = lockouts => Math.min(LOCK.lockoutMs * 2 ** Math.min(lockouts || 0, 20), LOCK.lockoutCapMs);
const scryptKey = (code, salt, N, r, p, length) => new Promise((resolve, reject) => scrypt(code, salt, length, { N, r, p, maxmem: 256 * N * r }, (error, key) => (error ? reject(error) : resolve(key))));
export async function hashCode(code) {
  const { N, r, p, keyLength } = LOCK, salt = randomBytes(16);
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${(await scryptKey(code, salt, N, r, p, keyLength)).toString('base64')}`;
}
// Only exactly what hashCode writes is accepted, so a hand-edited record can never make one check cost more.
export async function checkCode(code, stored) {
  const { N, r, p, keyLength } = LOCK, [kind, n, rr, pp, salt, hash, extra] = String(stored).split('$');
  const saltBytes = Buffer.from(salt || '', 'base64'), expected = Buffer.from(hash || '', 'base64');
  if (kind !== 'scrypt' || n !== String(N) || rr !== String(r) || pp !== String(p) || saltBytes.length !== 16 || expected.length !== keyLength || extra !== undefined) return false;
  return timingSafeEqual(await scryptKey(code, saltBytes, N, r, p, keyLength), expected);
}
// Names one stored hash (so its random salt): every set, change or reset gives a new one, whatever the clock says.
export const lockFingerprint = hash => createHash('sha256').update(String(hash)).digest('base64url').slice(0, 22);
// Unlock tokens are signed with their own key, derived from the guest-token secret, so neither can pass for the other.
// Bound to bucket, account, lock version and the hash's fingerprint: a changed or removed code kills every one of them.
const unlockKey = secret => createHmac('sha256', secret).update('album-unlock-v1').digest();
export function signUnlockToken(secret, { bucketId, uid, version, hash }, now = Date.now()) {
  const expiresAt = now + LOCK.unlockMs, body = b64(JSON.stringify({ b: bucketId, u: uid, v: version, s: lockFingerprint(hash), e: expiresAt }));
  return { unlockToken: `u.${body}.${createHmac('sha256', unlockKey(secret)).update(body).digest('base64url')}`, expiresAt };
}
export function verifyUnlockToken(secret, token, { bucketId, uid, version, hash }, now = Date.now()) {
  const [prefix, body, signature, extra] = String(token ?? '').split('.');
  if (prefix !== 'u' || !body || !signature || extra !== undefined || !Number.isInteger(version) || typeof hash !== 'string' || !hash) return false;
  const expected = createHmac('sha256', unlockKey(secret)).update(body).digest(), given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  try {
    const c = JSON.parse(Buffer.from(body, 'base64url').toString());
    return c.b === bucketId && c.u === uid && c.v === version && c.s === lockFingerprint(hash) && Number.isFinite(c.e) && c.e > now;
  } catch { return false; }
}
// Opaque page cursors (AES-256-GCM, own key from the secret), for routes that must not show what a store cursor holds
// (photo ids, times). Bound to route and bucket. Anything that does not open is a bad cursor.
const cursorKey = secret => createHmac('sha256', secret).update('page-cursor-v1').digest();
export function sealCursor(secret, cursor, scope) {
  if (!cursor) return null;
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', cursorKey(secret), iv).setAAD(Buffer.from(scope));
  const sealed = Buffer.concat([cipher.update(cursor, 'utf8'), cipher.final()]);
  return `c.${Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url')}`;
}
export function openCursor(secret, cursor, scope) {
  if (cursor === undefined || cursor === null) return undefined;
  const bad = () => new HttpError(400, 'Invalid page cursor.', 'INVALID_CURSOR');
  if (typeof cursor !== 'string' || !cursor.startsWith('c.') || cursor.length > 2048) throw bad();
  const raw = Buffer.from(cursor.slice(2), 'base64url');
  if (raw.length < 29) throw bad();
  try {
    const decipher = createDecipheriv('aes-256-gcm', cursorKey(secret), raw.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(scope));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch { throw bad(); }
}

// Walk JPEG segments to the first start-of-frame marker. Returns { width, height }, 'truncated' if the frame header
// lies beyond this buffer, or null when this is not a real JPEG.
export function scanJpeg(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return null;
  let i = 2;
  while (i + 4 <= buffer.length) {
    if (buffer[i] !== 0xff) return null;
    const marker = buffer[i + 1];
    if (marker === 0xff) { i += 1; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const length = buffer.readUInt16BE(i + 2);
    if (length < 2) return null;
    const baseline = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (baseline) {
      if (i + 9 > buffer.length) return 'truncated';
      const height = buffer.readUInt16BE(i + 5), width = buffer.readUInt16BE(i + 7);
      return width && height ? { width, height } : null;
    }
    i += 2 + length;
  }
  return 'truncated';
}
export function jpegSize(buffer) { const size = scanJpeg(buffer); return size === 'truncated' ? null : size; }

export function assertPhotoHeader(header, bytes, { maxBytes = LIMITS.fileBytes, maxEdge = LIMITS.edge } = {}) {
  if (!bytes || bytes > maxBytes) throw new HttpError(400, 'The photo is empty or too large.', 'INVALID_PHOTO');
  const size = jpegSize(header);
  if (!size) throw new HttpError(400, 'The upload is not a valid JPEG photo.', 'INVALID_PHOTO');
  if (Math.max(size.width, size.height) > maxEdge || size.width * size.height > LIMITS.pixels) throw new HttpError(400, 'The photo dimensions are too large.', 'INVALID_PHOTO');
  return size;
}

// A whole JPEG ends with the end-of-image marker FFD9, at most followed by zero padding. A body cut short does not.
// Browsers' canvas encoders always write it. Catches truncated uploads, not every corruption: the backup finds those.
export function hasJpegEnd(tail) {
  if (!tail?.length) return false;
  let end = tail.length;
  while (end > 0 && tail[end - 1] === 0) end -= 1;
  return end >= 2 && tail[end - 2] === 0xff && tail[end - 1] === 0xd9;
}

// Guest display names: control characters removed, trimmed, cut to 40. Empty means none.
export const GUEST_NAME_MAX = 40;
export function cleanGuestName(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'Your name must be text.', 'INVALID_NAME');
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, GUEST_NAME_MAX).trim();
}

// Same rule as Firestore document ids (api/_lib/customer-access.js validEventId), plus no control characters, which
// S3 keys and logs should never carry.
export const validEventId = id => typeof id === 'string' && id.length >= 1 && id.length <= 128 && !id.includes('/') && id !== '.' && id !== '..' && !/^__.*__$/.test(id) && !/[\u0000-\u001f\u007f]/.test(id);
export const SONG_MAX_BYTES = 15 * 1024 * 1024;
// Firestore reserves __...__ ids, so the lifecycle prefix cannot contain a real event's song.
export const songUploadKey = (eventId, uploadId) => `audio/__uploads__/${eventId}/${uploadId}.mp3`;
export const songKey = (eventId, uploadId, revision) => `audio/${eventId}/${uploadId}-${revision}.mp3`;

// MP3 checks on the first bytes only. id3Skip says where audio frames start after an optional ID3v2 tag.
export function id3Skip(head) {
  if (head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3') return 0;
  const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
  return 10 + size + (head[5] & 0x10 ? 10 : 0);
}
const MP3_BITRATES = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
// Length of the MPEG Layer III frame starting at i, or 0 if there is no valid frame header there.
export function mp3FrameLength(buf, i = 0) {
  if (i + 4 > buf.length || buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) return 0;
  const version = (buf[i + 1] >> 3) & 3, layer = (buf[i + 1] >> 1) & 3, rateIndex = (buf[i + 2] >> 2) & 3, bitIndex = buf[i + 2] >> 4;
  if (version === 1 || layer !== 1 || rateIndex === 3 || bitIndex === 0 || bitIndex === 15) return 0;
  const kbps = MP3_BITRATES[version === 3 ? 1 : 2][bitIndex], rate = MP3_RATES[version][rateIndex], padding = (buf[i + 2] >> 1) & 1;
  return Math.floor(((version === 3 ? 144000 : 72000) * kbps) / rate) + padding;
}
// Two consecutive valid frame headers: one alone could be chance bytes.
export function looksLikeMp3(frames) {
  const first = mp3FrameLength(frames, 0);
  return first > 4 && mp3FrameLength(frames, first) > 4;
}

export const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
export const validUid = value => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(value);

// Server-made ids only. The demo- prefix is what the demo cleanup's IAM policy is scoped to, so no other id may carry it.
export const DEMO_ID = /^demo-[a-f0-9]{32}$/;
export const newBucketId = demo => `${demo ? 'demo' : 'b'}-${randomBytes(16).toString('hex')}`;
export const TOMBSTONE_ID = /^((?:b|demo)-[a-f0-9]{32})\/([a-zA-Z0-9_-]{1,80})\.([a-f0-9]{32})$/;
export const validBucketId = value => typeof value === 'string' && (DEMO_ID.test(value) || /^b-[a-f0-9]{32}$/.test(value));

// Every durable object lives under buckets/<id>/. Unfinished uploads sit under incoming/<id>/ because S3 lifecycle
// prefixes cannot contain a wildcard, and only a top-level prefix can expire them. Thumbnails do not end in .jpg, so
// the backup notification (suffix .jpg) never fires for them.
export const objectKeys = {
  incomingImage: (b, p, u) => `incoming/${b}/${p}/${u}.jpg`,
  incomingThumb: (b, p, u) => `incoming/${b}/${p}/${u}.thumb`,
  image: (b, p, u) => `buckets/${b}/photos/${p}/${u}.jpg`,
  thumb: (b, p, u) => `buckets/${b}/photos/${p}/${u}.thumb`,
  backup: (b, p, u) => `buckets/${b}/backup/${p}/${u}.jpg`,
};
// Everything a guest's own photo occupies, for a permanent delete. The incoming keys hold noncurrent copies of the bytes.
export const photoObjects = (b, p, u) => ({
  photos: [objectKeys.image(b, p, u), objectKeys.thumb(b, p, u), objectKeys.incomingImage(b, p, u), objectKeys.incomingThumb(b, p, u)],
  backups: [objectKeys.backup(b, p, u)],
});
export function parseImageKey(key) {
  const m = String(key).match(/^buckets\/([a-z0-9-]+)\/photos\/([a-zA-Z0-9_-]{1,80})\/([a-f0-9]{32})\.jpg$/);
  return m && validBucketId(m[1]) ? { bucketId: m[1], photoId: m[2], uploadId: m[3] } : null;
}

export function cleanDetails(input) {
  const name = String(input?.name || '').trim(), date = String(input?.date || '').trim(), location = String(input?.location || '').trim();
  if (!name || name.length > 100 || !location || location.length > 160 || /[\u0000-\u001f]/.test(name + location)) throw new HttpError(400, 'Enter an event name (up to 100 characters) and location (up to 160 characters).', 'INVALID_DETAILS');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new HttpError(400, 'Choose a valid event date.', 'INVALID_DETAILS');
  return { name, date, location };
}
