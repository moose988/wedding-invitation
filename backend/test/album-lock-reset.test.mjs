// Album code W2: forgotten code reset by email link, the reset notice, owner alert emails, the SES mailer and the
// support reset script. Real handler and store over FakeDynamo; mail goes to an in-memory fake, never the network.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { LOCK, lockoutMs } from '../src/lib.mjs';
import { createSesMailer, lockoutEmail, maskEmail, ownerAddedEmail, resetEmail, validLinkBase } from '../src/mail.mjs';
import { runSupportReset } from '../scripts/album-lock-support-reset.mjs';
import { ADMIN, CUSTOMER, harness } from './helpers.mjs';

const EMAIL = 'Owner.Name@Example.COM', email = EMAIL.toLowerCase(), MIN = 60 * 1000, DAY = 24 * 60 * MIN, START = 1_800_000_000_000;
const BASE = 'https://events.example.test/photo-bucket-reset.html', FRESH_GAP = LOCK.freshMs + 1;
const users = { 'customer-token': { uid: CUSTOMER, email: EMAIL }, 'admin-token': { uid: ADMIN, email: 'admin@qd.test' }, 'other-token': { uid: 'other-uid', email: 'other@example.com' }, 'plain-token': CUSTOMER, 'third-token': { uid: 'third-uid', email: 'third@example.com' }, 'fourth-token': { uid: 'fourth-uid', email: 'fourth@example.com' } };
// No response may carry the hash, a stored or caller email in full, try state, the stored reset record, or any reset token.
const SECRETS = ['scrypt', email, 'admin@qd.test', 'other@example.com', 'third@example.com', 'fourth@example.com', '"hash"', 'setBy', 'lockouts', '"lockedUntil"', '"reset"', 'tokenHash', 'sends', 'LOCKTRY', 'spent', '"events"', 'eventSeq', '"owners":{', 'LOCKCEILING', '"seen"'];
// Admin views list owner uids by design; the lock and reset routes never return any account id.
const UIDS = [CUSTOMER, 'other-uid', 'third-uid', 'fourth-uid'];

function resetHarness({ enabled = true, linkBase = BASE, owners } = {}) {
  let now = START;
  const mails = [], tokens = [];
  let failMail = false;
  const sendMail = async message => {
    if (h.onSend) { const hook = h.onSend; h.onSend = null; await hook(message); }
    if (failMail) throw Object.assign(new Error('SES answered 500'), { name: 'MailError' });
    mails.push(message);
    const m = message.text.match(/#token=([A-Za-z0-9_-]+)/); if (m) tokens.push(m[1]);
  };
  const h = harness({ clock: () => now, verifyOwner: async t => { if (!users[t]) throw new Error('bad'); return users[t]; }, handlerOptions: { sendMail, forgotCode: { enabled, linkBase } } });
  const raw = h.call;
  h.call = async (method, path, { unlock, ...rest } = {}) => {
    const r = await raw(method, path, { ...rest, headers: { ...rest.headers, ...(unlock ? { 'x-album-unlock': unlock } : {}) } });
    const text = JSON.stringify(r.body) || '';
    for (const s of [...SECRETS, ...tokens, ...(path.includes('/lock') ? UIDS : [])]) assert.ok(!text.toLowerCase().includes(s.toLowerCase()), `${method} ${path} leaked ${s}: ${text}`);
    return r;
  };
  Object.assign(h, { mails, tokens, owners });
  h.failMail = on => { failMail = on; };
  h.tick = ms => { now += ms; }; h.now = () => now;
  h.meta = id => h.dynamo.dump().find(i => i.pk === `BUCKET#${id}` && i.sk === 'META');
  h.lock = id => h.meta(id)?.lock;
  h.tries = (id, uid = CUSTOMER) => h.dynamo.dump().find(i => i.pk === `BUCKET#${id}` && i.sk === `LOCKTRY#${uid}`);
  return h;
}
async function lockedBucket(h, code = '2468', owners = [CUSTOMER, 'other-uid']) {
  const id = (await h.createBucket({ owners, name: 'Sara and Omar' })).body.id;
  const set = await h.call('POST', `/b/${id}/lock`, { token: 'customer-token', body: { code } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  return { id, token: set.body.unlockToken };
}
const request = (h, id, token = 'customer-token', headers) => h.call('POST', `/b/${id}/lock/reset-request`, { token, body: {}, headers });
const preview = (h, id, resetToken, token = 'customer-token') => h.call('POST', `/b/${id}/lock/reset-preview`, { token, body: { token: resetToken } });
async function confirm(h, id, resetToken, newCode, { token = 'customer-token', ownersVersion } = {}) {
  const version = ownersVersion ?? (await preview(h, id, resetToken, token)).body?.ownersVersion ?? 0;
  return h.call('POST', `/b/${id}/lock/reset`, { token, body: { token: resetToken, newCode, ownersVersion: version } });
}
const unlock = (h, id, code, token = 'customer-token') => h.call('POST', `/b/${id}/lock/unlock`, { token, body: { code } });
const wrong = async (h, id, n, token = 'customer-token') => { let r; for (let i = 0; i < n; i++) r = await unlock(h, id, '0000', token); return r; };
async function requested(h, id, token) {
  const before = h.tokens.length, r = await request(h, id, token);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(h.tokens.length, before + 1, 'one link mailed');
  return h.tokens.at(-1);
}
async function captureLogs(fn) {
  const lines = [], saved = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  for (const k of Object.keys(saved)) console[k] = (...args) => lines.push(args.map(String).join(' '));
  try { await fn(); } finally { Object.assign(console, saved); }
  return lines;
}

// ---------- request ----------
test('reset request mails a one-time link to the setter\'s stored address, never the caller\'s, and stores only a hash', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  // A co-owner asks: the link still goes to lock.email, the setter's. The Host header plays no part in the link.
  const r = await request(h, id, 'other-token', { host: 'evil.example', 'x-forwarded-host': 'evil.example' });
  assert.equal(r.status, 202);
  assert.deepEqual(r.body, { sentTo: 'o***@example.com', expiresInMinutes: 30 });
  assert.equal(h.mails.length, 1);
  const mail = h.mails[0], token = h.tokens[0];
  assert.equal(mail.to, email);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');
  assert.ok(mail.text.includes(`${BASE}?bucket=${id}#token=${token}`), 'link from the configured base only');
  assert.ok(!mail.text.includes('evil.example') && !mail.html.includes('evil.example'));
  assert.ok(mail.html.includes(`href="${BASE}?bucket=${id}#token=${token}"`));
  const reset = h.lock(id).reset;
  assert.equal(reset.tokenHash, createHash('sha256').update(`album-reset-v1:${id}:${token}`).digest('hex'));
  assert.ok(!JSON.stringify(h.meta(id)).includes(token), 'the token itself is never stored');
  assert.equal(reset.expiresAt, START + 30 * MIN); assert.equal(reset.v, h.lock(id).version); assert.deepEqual(reset.sends, [START]);
  // The email carries no code, hash, account id or other secret.
  for (const s of ['scrypt', '2468', CUSTOMER, 'other-uid', reset.tokenHash]) assert.ok(!mail.text.includes(s) && !mail.html.includes(s), s);
  // A newer request replaces the older link.
  h.tick(MIN);
  const second = await requested(h, id);
  assert.notEqual(second, token);
  assert.equal((await preview(h, id, token)).body.code, 'RESET_LINK_INVALID', 'only the newest link works');
  assert.equal((await preview(h, id, second)).status, 200);
});

test('who may ask: listed owners only, admins never, strangers learn nothing; with no code the answer has the same shape', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  for (const [token, status, code] of [['admin-token', 403, 'OWNER_ONLY'], ['third-token', 403, 'NOT_AN_OWNER'], [undefined, 401, 'UNAUTHENTICATED']]) {
    const r = await h.call('POST', `/b/${id}/lock/reset-request`, { token, body: {} });
    assert.deepEqual([r.status, r.body.code], [status, code], String(token));
  }
  // An admin listed as an owner is still refused.
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: ADMIN } });
  assert.equal((await request(h, id, 'admin-token')).body.code, 'OWNER_ONLY');
  // A stranger gets the same answer on a locked and an unlocked bucket, before anything about the lock is read.
  const plain = (await h.createBucket({ owners: [CUSTOMER] })).body.id;
  const a = await request(h, id, 'third-token'), b = await request(h, plain, 'third-token');
  assert.deepEqual([a.status, a.body], [b.status, b.body]);
  assert.equal(h.mails.length, 0);
  // An owner of a bucket with no code: same status and keys, nothing sent, nothing stored. (No time padding: only listed
  // owners get here, and they already see `locked` in the view.)
  const none = await request(h, plain);
  assert.deepEqual([none.status, Object.keys(none.body).sort()], [202, ['expiresInMinutes', 'sentTo']]);
  assert.equal(none.body.sentTo, null); assert.equal(h.mails.length, 0); assert.equal(h.meta(plain).lock, undefined);
  const sent = await request(h, id);
  assert.deepEqual([sent.status, Object.keys(sent.body).sort()], [202, ['expiresInMinutes', 'sentTo']]);
  // An owner added after the code was set may ask too: the reset is how they get the code.
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  assert.equal((await request(h, id, 'third-token')).status, 202);
});

test('at most 3 links an hour per bucket; the 4th answers 429 with retryAfter and sends nothing, even in parallel', async () => {
  const h2 = resetHarness(), { id: b } = await lockedBucket(h2);
  for (let i = 0; i < 3; i++) { assert.equal((await request(h2, b)).status, 202); h2.tick(10 * MIN); }
  const fourth = await request(h2, b, 'other-token');
  assert.deepEqual([fourth.status, fourth.body.code, fourth.body.retryAfter], [429, 'RESET_RATE_LIMITED', 30 * 60]);
  assert.equal(fourth.headers['retry-after'], String(30 * 60));
  assert.equal(h2.mails.length, 3);
  h2.tick(30 * MIN);
  assert.equal((await request(h2, b)).status, 202, 'the oldest send is an hour old');
  // Parallel requests on a fresh bucket: never more than 3 mails.
  const h3 = resetHarness(), { id: c } = await lockedBucket(h3);
  const all = await Promise.all(Array.from({ length: 12 }, (_, i) => request(h3, c, i % 2 ? 'other-token' : 'customer-token')));
  assert.equal(h3.mails.length, 3, `mails: ${h3.mails.length}`);
  assert.equal(all.filter(r => r.status === 202).length, 3);
  assert.ok(all.every(r => r.status === 202 || (r.status === 429 && r.body.code === 'RESET_RATE_LIMITED') || (r.status === 503 && r.body.code === 'BUSY')), JSON.stringify(all.map(r => r.body.code)));
});

test('a failed mail answers the same 202, discards the stored link, logs no address or token, and still counts', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  h.failMail(true);
  let r;
  const lines = await captureLogs(async () => { r = await request(h, id); });
  assert.deepEqual([r.status, r.body], [202, { sentTo: 'o***@example.com', expiresInMinutes: 30 }]);
  assert.equal(h.lock(id).reset.tokenHash, undefined, 'no usable link is left behind');
  assert.equal(h.lock(id).reset.expiresAt, undefined);
  assert.deepEqual(h.lock(id).reset.sends, [START], 'a failed send counts toward the hourly limit');
  assert.equal(lines.length, 1);
  const log = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(log).sort(), ['albumLockMailFailed', 'bucketId', 'error', 'kind']);
  assert.deepEqual([log.kind, log.bucketId, log.error], ['reset', id, 'MailError']);
  for (const s of [email, 'o***', '@', 'scrypt']) assert.ok(!lines[0].includes(s), s);
  h.failMail(false);
  const token = await requested(h, id);
  assert.equal((await preview(h, id, token)).status, 200);
});

test('flag off: request, preview and reset answer 503 RESET_DISABLED, nothing is sent or stored, alerts stay quiet', async () => {
  for (const options of [{ enabled: false }, { enabled: true, linkBase: 'http://events.example.test/reset.html' }, { enabled: true, linkBase: `${BASE}?x=1` }, { enabled: true, linkBase: '' }]) {
    let h;
    const lines = await captureLogs(async () => { h = resetHarness(options); });
    if (options.enabled) assert.ok(lines.some(l => l.includes('forgotCodeDisabled')), 'a bad link base is reported at start');
    const { id } = await lockedBucket(h);
    for (const [path, body] of [['/lock/reset-request', {}], ['/lock/reset-preview', { token: 'x'.repeat(43) }], ['/lock/reset', { token: 'x'.repeat(43), newCode: '1111', ownersVersion: 0 }]]) {
      const r = await h.call('POST', `/b/${id}${path}`, { token: 'customer-token', body });
      assert.deepEqual([r.status, r.body.code], [503, 'RESET_DISABLED'], `${JSON.stringify(options)} ${path}`);
      assert.match(r.body.error, /not available/);
    }
    assert.equal(h.lock(id).reset, undefined);
    await wrong(h, id, 5, 'other-token');
    await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
    assert.equal(h.mails.length, 0);
  }
});

// ---------- preview and confirm ----------
test('preview shows who will get the new code, with masked addresses only where known, and does not use the link', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid', ADMIN]);
  // other-uid is removed and added back (re-linked); third-uid is added after the code was set.
  await h.call('DELETE', `/b/${id}/owners/other-uid`, { token: 'admin-token' });
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'other-uid' } });
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  const token = await requested(h, id);
  const p = await preview(h, id, token, 'other-token');
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(Object.keys(p.body).sort(), ['expiresAt', 'owners', 'ownersVersion']);
  assert.equal(p.body.expiresAt, START + 30 * MIN); assert.equal(p.body.ownersVersion, h.meta(id).ownersRev);
  assert.deepEqual(p.body.owners, [
    { you: true, setCode: false, hadCode: false, email: 'o***@example.com' },
    { you: false, setCode: true, hadCode: true, email: 'o***@example.com' },
    { you: false, setCode: false, hadCode: false, email: null },
  ], 'the admin is never on the list; the caller and the setter show masked; others show only their flags');
  assert.equal(p.body.owners.length, 3);
  for (const o of p.body.owners) assert.deepEqual(Object.keys(o).sort(), ['email', 'hadCode', 'setCode', 'you']);
  assert.equal((await preview(h, id, token)).status, 200, 'preview does not use the link up');
  for (const [bad, label] of [['', 'empty'], ['x'.repeat(43), 'unknown'], [token.slice(0, -1), 'short'], [123, 'number']]) {
    const r = await h.call('POST', `/b/${id}/lock/reset-preview`, { token: 'customer-token', body: { token: bad } });
    assert.deepEqual([r.status, r.body.code], [400, 'RESET_LINK_INVALID'], label);
  }
  assert.equal((await preview(h, id, token, 'admin-token')).body.code, 'OWNER_ONLY');
});

test('reset sets the new code, kills old unlock tokens, rebuilds the owners, clears the caller\'s lockout and notifies the others', async () => {
  const h = resetHarness(), { id, token: oldUnlock } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid', ADMIN]);
  await h.call('DELETE', `/b/${id}/owners/other-uid`, { token: 'admin-token' });
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'other-uid' } });
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  assert.equal((await wrong(h, id, 5)).body.code, 'ALBUM_LOCKED_OUT', 'the setter forgot and is locked out');
  const before = h.lock(id), resetToken = await requested(h, id);
  h.tick(MIN);
  const r = await confirm(h, id, resetToken, '1357');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['expiresAt', 'locked', 'unlockToken']);
  const lock = h.lock(id);
  assert.equal(lock.version, before.version + 1);
  assert.deepEqual(Object.keys(lock.owners).sort(), [CUSTOMER, 'other-uid', 'third-uid'], 'every current owner but the admin');
  assert.ok(Object.values(lock.owners).every(t => t === START + MIN), 'each with the reset time');
  assert.deepEqual([lock.setBy, lock.setAt, lock.email], [CUSTOMER, START + MIN, email]);
  assert.equal(lock.reset.tokenHash, undefined, 'the link is used up in the same write');
  assert.deepEqual(lock.events.at(-1), { type: 'reset-by-email', uid: CUSTOMER, at: START + MIN });
  assert.equal(h.tries(id), undefined, 'the caller\'s own lockout is gone');
  assert.deepEqual(h.meta(id).resetNotice, { at: START + MIN, by: 'email', seen: { [CUSTOMER]: START + MIN } });
  // Old tokens and the old code are dead; the new code works for everyone on the rebuilt list.
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: oldUnlock })).status, 423);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: r.body.unlockToken })).status, 200);
  assert.equal((await unlock(h, id, '2468', 'other-token')).body.code, 'WRONG_CODE');
  for (const t of ['customer-token', 'other-token', 'third-token']) assert.equal((await unlock(h, id, '1357', t)).status, 200, t);
  assert.equal((await unlock(h, id, '1357', 'admin-token')).body.code, 'OWNER_ONLY');
  // The link works once.
  const again = await h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token: resetToken, newCode: '9999', ownersVersion: h.meta(id).ownersRev } });
  assert.deepEqual([again.status, again.body.code], [400, 'RESET_LINK_INVALID']);
  assert.equal((await unlock(h, id, '1357')).status, 200);
});

test('reset notice: other owners see it once each, the resetter and admins never, and acknowledging is per account', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'other-token' })).body.resetNotice, null);
  const token = await requested(h, id);
  h.tick(MIN); assert.equal((await confirm(h, id, token, '1357')).status, 200);
  const at = START + MIN;
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'customer-token' })).body.resetNotice, null, 'the resetter knows');
  assert.deepEqual((await h.call('GET', `/b/${id}`, { token: 'other-token' })).body.resetNotice, { at, by: 'email' });
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'admin-token' })).body.resetNotice, undefined);
  assert.deepEqual((await h.call('GET', '/owner/list', { token: 'other-token' })).body.items[0].resetNotice, { at, by: 'email' });
  // An ack of an older notice never hides a newer one.
  const stale = await h.call('POST', `/b/${id}/lock/notice/ack`, { token: 'other-token', body: { at: at - 1 } });
  assert.deepEqual([stale.status, stale.body], [200, { resetNotice: { at, by: 'email' } }]);
  const ack = await h.call('POST', `/b/${id}/lock/notice/ack`, { token: 'other-token', body: { at } });
  assert.deepEqual([ack.status, ack.body], [200, { resetNotice: null }]);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'other-token' })).body.resetNotice, null);
  assert.equal((await h.call('POST', `/b/${id}/lock/notice/ack`, { token: 'other-token', body: { at } })).status, 200, 'idempotent');
  assert.equal((await h.call('POST', `/b/${id}/lock/notice/ack`, { token: 'admin-token', body: { at } })).body.code, 'OWNER_ONLY');
  assert.equal((await h.call('POST', `/b/${id}/lock/notice/ack`, { token: 'other-token', body: { at: 'x' } })).body.code, 'INVALID_REQUEST');
  // An owner added later sees it too, until 30 days have passed.
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  assert.deepEqual((await h.call('GET', `/b/${id}`, { token: 'third-token' })).body.resetNotice, { at, by: 'email' });
  h.tick(30 * DAY);
  assert.equal((await h.call('GET', `/b/${id}`, { token: 'third-token' })).body.resetNotice, null);
  // The notice stays after the code is removed: it is about what happened.
  h.tick(-30 * DAY);
  await h.call('POST', `/b/${id}/lock/remove`, { token: 'customer-token', body: { code: '1357' } });
  assert.deepEqual((await h.call('GET', `/b/${id}`, { token: 'third-token' })).body.resetNotice, { at, by: 'email' });
});

test('a link expires after exactly 30 minutes', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h), token = await requested(h, id);
  h.tick(30 * MIN - 1);
  const version = (await preview(h, id, token)).body.ownersVersion;
  h.tick(1);
  assert.equal((await preview(h, id, token)).body.code, 'RESET_LINK_INVALID');
  const r = await h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token, newCode: '1357', ownersVersion: version } });
  assert.deepEqual([r.status, r.body.code], [400, 'RESET_LINK_INVALID']);
  assert.equal((await unlock(h, id, '2468')).status, 200, 'the code is unchanged');
});

test('a link is bound to its bucket and to the code\'s version: another bucket, a changed code or a removed code refuse it', async () => {
  const h = resetHarness(), { id: a } = await lockedBucket(h), { id: b } = await lockedBucket(h);
  const tokenA = await requested(h, a);
  assert.equal((await preview(h, b, tokenA)).body.code, 'RESET_LINK_INVALID');
  // Even with B's stored hash overwritten by A's, the bucket id in the hash refuses it.
  const metaB = h.meta(b); h.dynamo.put({ ...metaB, lock: { ...metaB.lock, reset: { ...h.lock(a).reset, v: metaB.lock.version } } });
  assert.equal((await confirm(h, b, tokenA, '1111', { ownersVersion: 0 })).body.code, 'RESET_LINK_INVALID');
  assert.equal((await preview(h, a, tokenA)).status, 200, 'still good where it belongs');
  // The owner remembers and changes the code: the link dies with the old version.
  assert.equal((await h.call('POST', `/b/${a}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '3579' } })).status, 200);
  assert.equal((await preview(h, a, tokenA)).body.code, 'RESET_LINK_INVALID');
  // A removed code has no link either.
  const tokenB = await requested(h, b);
  await h.call('POST', `/b/${b}/lock/remove`, { token: 'customer-token', body: { code: '2468' } });
  assert.equal((await confirm(h, b, tokenB, '1111', { ownersVersion: 0 })).body.code, 'RESET_LINK_INVALID');
  assert.equal(h.lock(b), undefined);
});

test('two resets racing with the same link: exactly one wins, and the code is the winner\'s', async () => {
  for (let round = 0; round < 10; round++) {
    const h = resetHarness(), { id } = await lockedBucket(h), token = await requested(h, id);
    const version = (await preview(h, id, token)).body.ownersVersion;
    const [x, y] = await Promise.all([
      h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token, newCode: '1111', ownersVersion: version } }),
      h.call('POST', `/b/${id}/lock/reset`, { token: 'other-token', body: { token, newCode: '2222', ownersVersion: version } }),
    ]);
    const wins = [x, y].filter(r => r.status === 200);
    assert.equal(wins.length, 1, JSON.stringify([x.body, y.body]));
    const loser = x.status === 200 ? y : x;
    assert.deepEqual([loser.status, loser.body.code], [400, 'RESET_LINK_INVALID']);
    const code = x.status === 200 ? '1111' : '2222', who = x.status === 200 ? 'customer-token' : 'other-token';
    assert.equal((await unlock(h, id, code, who)).status, 200);
    assert.equal(h.lock(id).version, h.lock(id).reset.v + 1, 'bumped once');
  }
});

test('owners changed between preview and reset: 409 OWNERS_CHANGED and the link is kept for a fresh preview', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h), token = await requested(h, id);
  const version = (await preview(h, id, token)).body.ownersVersion;
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  const r = await h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token, newCode: '1357', ownersVersion: version } });
  assert.deepEqual([r.status, r.body.code], [409, 'OWNERS_CHANGED']);
  assert.ok(h.lock(id).reset.tokenHash, 'not used up');
  const fresh = await preview(h, id, token);
  assert.equal(fresh.body.owners.length, 3);
  assert.equal((await confirm(h, id, token, '1357', { ownersVersion: fresh.body.ownersVersion })).status, 200);
  assert.deepEqual(Object.keys(h.lock(id).owners).sort(), [CUSTOMER, 'other-uid', 'third-uid']);
  // An owner change landing between the handler's read and its write is caught by the ownersRev condition.
  const t2 = await requested(h, id), v2 = (await preview(h, id, t2)).body.ownersVersion;
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.constructor.name === 'TransactWriteCommand' && JSON.stringify(command.input).includes('reset-by-email')) { once = false; await h.store.removeOwner(id, 'third-uid', h.now()); }
    return send(command);
  };
  const raced = await h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token: t2, newCode: '2468', ownersVersion: v2 } });
  assert.deepEqual([raced.status, raced.body.code], [409, 'OWNERS_CHANGED']);
  assert.equal(h.lock(id).owners['third-uid'] !== undefined, false, 'removed owner stays off the list');
  for (const bad of [undefined, '1', 1.5, -1]) {
    const r2 = await h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token: t2, newCode: '1357', ownersVersion: bad } });
    assert.deepEqual([r2.status, r2.body.code], [400, 'INVALID_REQUEST'], String(bad));
  }
});

test('admins can never use a reset link: no preview, no reset, the link stays, and photos stay 403 for them', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid', ADMIN]), token = await requested(h, id);
  const r = await h.call('POST', `/b/${id}/lock/reset`, { token: 'admin-token', body: { token, newCode: '1111', ownersVersion: h.meta(id).ownersRev ?? 0 } });
  assert.deepEqual([r.status, r.body.code], [403, 'OWNER_ONLY']);
  assert.ok(h.lock(id).reset.tokenHash, 'not used up');
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'admin-token' })).status, 403);
  assert.equal((await confirm(h, id, token, '1111')).status, 200);
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'admin-token' })).status, 403);
});

test('reset needs a 4 digit code and an email on the caller, and refuses before using the link', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h), token = await requested(h, id);
  for (const newCode of ['123', '12345', 'abcd', 1234, undefined]) {
    const r = await h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token, newCode, ownersVersion: 0 } });
    assert.deepEqual([r.status, r.body.code], [400, 'INVALID_CODE'], String(newCode));
  }
  const r = await h.call('POST', `/b/${id}/lock/reset`, { token: 'plain-token', body: { token, newCode: '1111', ownersVersion: 0 } });
  assert.deepEqual([r.status, r.body.code], [400, 'NO_EMAIL']);
  assert.ok(h.lock(id).reset.tokenHash);
});

test('a reset whose write landed but answered an error is reported as done', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h), token = await requested(h, id);
  const version = (await preview(h, id, token)).body.ownersVersion;
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    const out = await send(command);
    if (once && command.constructor.name === 'TransactWriteCommand' && JSON.stringify(command.input).includes('reset-by-email')) { once = false; throw Object.assign(new Error('lost'), { name: 'InternalServerError' }); }
    return out;
  };
  const r = await h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token, newCode: '1357', ownersVersion: version } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await h.call('GET', `/b/${id}/photos`, { token: 'customer-token', unlock: r.body.unlockToken })).status, 200);
});

test('a lock written before lock.owners existed recovers by reset, and a bucket whose owners list became empty too', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  const meta = h.meta(id), { owners, events, eventSeq, ...legacy } = meta.lock;
  h.dynamo.put({ ...meta, lock: legacy });
  const token = await requested(h, id);
  assert.equal((await confirm(h, id, token, '1357', { token: 'other-token' })).status, 200);
  assert.deepEqual(Object.keys(h.lock(id).owners).sort(), [CUSTOMER, 'other-uid']);
  assert.equal(h.lock(id).eventSeq, 1);
  assert.equal(h.lock(id).email, 'other@example.com', 'the account that set the new code is now the one links go to');
  // Everyone removed and re-linked: lock.owners is {} and nobody can unlock until a reset.
  await h.call('DELETE', `/b/${id}/owners/${CUSTOMER}`, { token: 'admin-token' });
  await h.call('DELETE', `/b/${id}/owners/other-uid`, { token: 'admin-token' });
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: CUSTOMER } });
  assert.deepEqual(h.lock(id).owners, {});
  assert.equal((await unlock(h, id, '1357')).body.code, 'OWNER_ONLY');
  h.tick(2 * 60 * MIN);
  const t2 = h.tokens.length; await request(h, id); assert.equal(h.mails.at(-1).to, 'other@example.com');
  assert.equal((await confirm(h, id, h.tokens[t2], '8642')).status, 200);
  assert.equal((await unlock(h, id, '8642')).status, 200);
});

// ---------- alert emails ----------
test('a lockout mails the owner at most once an hour per bucket, with no code, account or address in it', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid', 'third-uid']);
  assert.equal((await wrong(h, id, 5, 'other-token')).body.code, 'ALBUM_LOCKED_OUT');
  assert.equal(h.mails.length, 1);
  const mail = h.mails[0];
  assert.equal(mail.to, email);
  assert.ok(!mail.text.includes('Sara and Omar') && !mail.html.includes('Sara and Omar'), 'event names are typed by people: kept out of security mail');
  for (const s of ['2468', '0000', 'other-uid', 'other@example.com', 'scrypt', '#token=']) assert.ok(!mail.text.includes(s) && !mail.html.includes(s), s);
  await wrong(h, id, 5, 'third-token');
  assert.equal(h.mails.length, 1, 'a second lockout within the hour sends nothing');
  h.tick(60 * MIN);
  await wrong(h, id, 5, 'customer-token');
  assert.equal(h.mails.length, 2);
  assert.match(h.mails[1].text, /3 times in the last day/);
  // A failing alert mail does not change the answer, and its log carries nothing personal.
  h.tick(60 * MIN); h.tick(DAY);
  h.failMail(true);
  let r; const lines = await captureLogs(async () => { r = await wrong(h, id, 5, 'other-token'); });
  assert.deepEqual([r.status, r.body.code], [429, 'ALBUM_LOCKED_OUT']);
  assert.deepEqual(JSON.parse(lines[0]), { albumLockMailFailed: true, kind: 'lockout', bucketId: id, error: 'MailError' });
});

test('an owner added after the code was set mails the owner, at most once an hour per bucket', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  assert.equal(h.mails.length, 1);
  assert.equal(h.mails[0].to, email);
  for (const s of ['third-uid', 'third@example.com', '2468']) assert.ok(!h.mails[0].text.includes(s), s);
  assert.match(h.mails[0].text, /new owner/);
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'fourth-uid' } });
  assert.equal(h.mails.length, 1, 'already an owner, then throttled');
  h.tick(60 * MIN);
  await h.call('POST', `/b/${id}/owners`, { token: 'admin-token', body: { uid: 'fifth-uid' } });
  assert.equal(h.mails.length, 2);
  // No code, no mail.
  const plain = (await h.createBucket({ owners: [CUSTOMER] })).body.id;
  await h.call('POST', `/b/${plain}/owners`, { token: 'admin-token', body: { uid: 'third-uid' } });
  assert.equal(h.mails.length, 2);
});

test('nothing logged by the reset flow carries a token, an address or a code', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  const lines = await captureLogs(async () => {
    const token = await requested(h, id);
    await preview(h, id, token); await confirm(h, id, token, '1357');
    await confirm(h, id, token, '1357');
    await h.call('POST', `/b/${id}/lock/reset-preview`, { token: 'customer-token', body: { token: 'y'.repeat(43) } });
  });
  const all = lines.join('\n');
  for (const s of [...h.tokens, email, '1357', '2468', 'scrypt']) assert.ok(!all.includes(s), s);
});

// ---------- mail module ----------
test('email bodies are bilingual plain sentences without dashes, carry no event name, and escape the link', () => {
  const link = `${BASE}?bucket=b-1#token=abc`;
  for (const m of [resetEmail({ link }), lockoutEmail({ count: 2 }), lockoutEmail({ count: 1 }), ownerAddedEmail()]) {
    assert.ok(/[\u0600-\u06FF]/.test(m.text) && /[A-Za-z]/.test(m.text), 'Arabic and English');
    assert.ok(/[\u0600-\u06FF]/.test(m.subject) && /[A-Za-z]/.test(m.subject));
    assert.ok(!/[-\u2010-\u2015]/.test(m.text.replaceAll(link, '')), `no dashes: ${m.text}`);
    assert.ok(!/[-\u2010-\u2015]/.test(m.subject));
    assert.ok(m.html.includes('dir="rtl"'));
    assert.ok(!/\p{Cf}/u.test(m.text + m.html + m.subject), 'no format characters');
    assert.equal((m.text.match(/https?:\/\//g) || []).length, m === undefined ? 0 : (m.text.includes(link) ? 2 : 0), 'the only URL is the reset link, once per language');
  }
  // Whatever the event is called, nothing of it reaches the mail.
  const tricky = resetEmail({ link, eventName: '\u202Eevil.example\u202C https://phish.example' });
  assert.ok(!tricky.text.includes('phish') && !tricky.text.includes('evil') && !/\u202E/.test(tricky.text));
  assert.ok(resetEmail({ link }).html.includes('href="https://events.example.test/photo-bucket-reset.html?bucket=b-1#token=abc"'));
  assert.ok(resetEmail({ link: 'https://x.test/r.html?bucket=b-1#token="><script>' }).html.includes('&quot;&gt;&lt;script&gt;'), 'the link is escaped in HTML');
  assert.deepEqual([maskEmail('carol@gmail.com'), maskEmail('c@gmail.com'), maskEmail(null), maskEmail('nonsense')], ['c***@gmail.com', 'c***@gmail.com', null, null]);
  assert.equal(validLinkBase('https://events.qdsystems.ae/photo-bucket-reset.html'), true);
  for (const bad of ['http://events.qdsystems.ae/r.html', 'https://x/r.html?a=1', 'https://x/r.html#a', 'nonsense', '', undefined, 'https://user:pw@x/r.html']) assert.equal(validLinkBase(bad), false, String(bad));
});

test('the SES mailer signs a SendEmail v2 call for eu-north-1, and reports failures without the response body', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'dummysecret', AWS_SESSION_TOKEN: 'dummytoken' });
  try {
    const calls = []; let response = { status: 200, text: async () => '{"MessageId":"m"}' };
    const send = createSesMailer({ region: 'eu-north-1', from: 'QD Events <no-reply@qdsystems.ae>', fetchImpl: async (url, init) => { calls.push({ url, init }); return response; } });
    await send({ to: 'owner@example.com', subject: 'S', text: 'T', html: '<p>H</p>' });
    const { url, init } = calls[0];
    assert.equal(url, 'https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails');
    assert.equal(init.method, 'POST'); assert.ok(init.signal, 'has a timeout');
    assert.deepEqual(JSON.parse(init.body), { FromEmailAddress: 'QD Events <no-reply@qdsystems.ae>', Destination: { ToAddresses: ['owner@example.com'] }, Content: { Simple: { Subject: { Data: 'S', Charset: 'UTF-8' }, Body: { Text: { Data: 'T', Charset: 'UTF-8' }, Html: { Data: '<p>H</p>', Charset: 'UTF-8' } } } } });
    // Recompute the SigV4 signature by hand, independently of the signing library.
    const auth = init.headers.authorization, [, date, region, service, signedHeaders, signature] = auth.match(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/);
    assert.deepEqual([region, service], ['eu-north-1', 'ses']);
    const list = signedHeaders.split(';'), sha = v => createHash('sha256').update(v).digest('hex'), hmac = (k, v) => createHmac('sha256', k).update(v).digest();
    for (const name of ['host', 'x-amz-date', 'content-type', 'x-amz-security-token']) assert.ok(list.includes(name), name);
    const get = name => (name === 'host' ? 'email.eu-north-1.amazonaws.com' : init.headers[name]);
    const canonical = ['POST', '/v2/email/outbound-emails', '', ...list.map(n => `${n}:${get(n)}`), '', signedHeaders, init.headers['x-amz-content-sha256'] || sha(init.body)].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', get('x-amz-date'), `${date}/${region}/${service}/aws4_request`, sha(canonical)].join('\n');
    const key = hmac(hmac(hmac(hmac('AWS4dummysecret', date), region), service), 'aws4_request');
    assert.equal(createHmac('sha256', key).update(toSign).digest('hex'), signature);
    response = { status: 400, text: async () => 'MessageRejected: owner@example.com is not verified' };
    const error = await send({ to: 'owner@example.com', subject: 'S', text: 'T' }).catch(e => e);
    assert.match(error.message, /400/); assert.ok(!error.message.includes('owner@example.com'));
    assert.equal(JSON.parse(calls[1].init.body).Content.Simple.Body.Html, undefined, 'text only when no html');
    for (const to of ['a@b.c\r\nBcc: x@y', 'nope', '', null]) await assert.rejects(send({ to, subject: 'S', text: 'T' }), /recipient/i);
    assert.equal(calls.length, 2, 'a bad recipient never reaches SES');
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
});

// ---------- support reset script ----------
test('support reset: a dry run by default, prints no secrets, and with --confirm removes the code, notes it and clears tries', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid', 'third-uid']);
  await wrong(h, id, 5, 'other-token'); await wrong(h, id, 2, 'third-token');
  await requested(h, id);
  const before = JSON.stringify(h.dynamo.dump());
  const out = [];
  const print = line => out.push(line);
  assert.equal(await runSupportReset(['shared', id], { store: h.store, print, now: h.now }), 0);
  assert.equal(JSON.stringify(h.dynamo.dump()), before, 'a dry run changes nothing');
  const dry = out.join('\n');
  assert.match(dry, /Dry run/); assert.match(dry, /--confirm/); assert.match(dry, new RegExp(id));
  assert.match(dry, /o\*\*\*@example\.com/, 'masked address so support can check with the customer');
  for (const s of ['scrypt', email, '2468', h.lock(id).reset.tokenHash, ...h.tokens, h.lock(id).hash]) assert.ok(!dry.includes(s), s);
  out.length = 0;
  h.tick(MIN);
  assert.equal(await runSupportReset(['shared', id, '--confirm'], { store: h.store, print, now: h.now }), 0);
  const meta = h.meta(id);
  assert.equal(meta.lock, undefined);
  assert.deepEqual(meta.resetNotice, { at: START + MIN, by: 'support', seen: {} });
  const audit = h.dynamo.dump().filter(i => i.pk === `BUCKET#${id}` && i.sk.startsWith('LOCKAUDIT#'));
  assert.equal(audit.length, 1); assert.deepEqual([audit[0].type, audit[0].at], ['support-reset', START + MIN]);
  assert.equal(h.dynamo.dump().filter(i => i.pk === `BUCKET#${id}` && (i.sk.startsWith('LOCKTRY#') || i.sk === 'LOCKCEILING')).length, 0, 'tries on this bucket start over');
  for (const s of ['scrypt', email, '2468', ...h.tokens]) assert.ok(!out.join('\n').includes(s), s);
  // Owners see the notice and can set a fresh code, which takes the current owners.
  assert.deepEqual((await h.call('GET', `/b/${id}`, { token: 'other-token' })).body.resetNotice, { at: START + MIN, by: 'support' });
  assert.equal((await h.call('POST', `/b/${id}/lock`, { token: 'third-token', body: { code: '1357' } })).status, 200);
  assert.deepEqual(Object.keys(h.lock(id).owners).sort(), [CUSTOMER, 'other-uid', 'third-uid']);
  assert.equal((await unlock(h, id, '1357', 'other-token')).status, 200, 'the old lockout is gone');
  // Nothing to do on a bucket with no code; bad arguments are refused before any read.
  out.length = 0;
  const plain = (await h.createBucket({ owners: [CUSTOMER] })).body.id;
  assert.equal(await runSupportReset(['shared', plain, '--confirm'], { store: h.store, print, now: h.now }), 0);
  assert.match(out.join('\n'), /no album code/i); assert.equal(h.meta(plain).resetNotice, undefined);
  assert.match(out.join('\n'), /cleared/i, 'with --confirm the counters are still cleared');
  for (const args of [[], ['shared'], ['shared', 'not-a-bucket'], ['Bad Stage', id], ['shared', id, '--force'], ['shared', `b-${'0'.repeat(32)}`, '--confirm']]) {
    out.length = 0;
    assert.notEqual(await runSupportReset(args, { store: h.store, print, now: h.now }), 0, JSON.stringify(args));
  }
});

test('support reset refuses a code that changed between its read and its write', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.constructor.name === 'TransactWriteCommand' && JSON.stringify(command.input).includes('support-reset')) { once = false; await h.call('POST', `/b/${id}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '1357' } }); }
    return send(command);
  };
  const out = [];
  assert.equal(await runSupportReset(['shared', id, '--confirm'], { store: h.store, print: l => out.push(l), now: h.now }), 1);
  assert.match(out.join('\n'), /changed/);
  assert.ok(h.lock(id), 'nothing removed'); assert.equal(h.meta(id).resetNotice, undefined);
  assert.equal((await unlock(h, id, '1357')).status, 200);
});

test('LOCK settings this flow relies on are unchanged', () => {
  assert.deepEqual([LOCK.maxTries, lockoutMs(0)], [5, 15 * MIN]);
});

// ---------- fix round 1 ----------
test('H1: a co-owner fills the bucket ceiling, then the setter resets: every owner can use the new code at once', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid', 'third-uid', 'fourth-uid']);
  await wrong(h, id, 5, 'other-token'); h.tick(16 * MIN); await wrong(h, id, 5, 'other-token');
  assert.equal(h.dynamo.dump().find(i => i.pk === `BUCKET#${id}` && i.sk === 'LOCKCEILING').spent.length, 10, 'ceiling full');
  h.tick(FRESH_GAP);
  assert.equal((await unlock(h, id, '2468', 'third-token')).body.code, 'ALBUM_LOCKED_OUT', 'a third owner who never tried is shut out too');
  const token = await requested(h, id);
  assert.equal((await confirm(h, id, token, '1357')).status, 200);
  assert.equal(h.dynamo.dump().filter(i => i.pk === `BUCKET#${id}` && (i.sk === 'LOCKCEILING' || i.sk.startsWith('LOCKTRY#'))).length, 0, 'old guesses say nothing about the new code');
  for (const t of ['other-token', 'third-token', 'fourth-token', 'customer-token']) { const r = await unlock(h, id, '1357', t); assert.equal(r.status, 200, `${t}: ${JSON.stringify(r.body)}`); }
});

test('H1: a co-owner resets with a forwarded link; the old setter, no longer exempt from the ceiling, can still unlock', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid', 'third-uid']);
  await wrong(h, id, 5, 'other-token'); await wrong(h, id, 5, 'third-token');
  h.tick(FRESH_GAP);
  const token = await requested(h, id); // mailed to the setter, who forwards it
  assert.equal((await confirm(h, id, token, '1357', { token: 'other-token' })).status, 200);
  assert.equal(h.lock(id).setBy, 'other-uid');
  const r = await unlock(h, id, '1357', 'customer-token');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await unlock(h, id, '1357', 'third-token')).status, 200);
});

test('L1: a request whose mail fails keeps the previous, already mailed link working', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h), first = await requested(h, id);
  h.tick(MIN); h.failMail(true);
  await captureLogs(async () => assert.equal((await request(h, id)).status, 202));
  h.failMail(false);
  assert.equal((await preview(h, id, first)).status, 200, 'link 1 still works');
  assert.equal(h.lock(id).reset.expiresAt, START + 30 * MIN, 'with its own expiry');
  assert.deepEqual(h.lock(id).reset.sends, [START, START + MIN]);
  assert.equal((await confirm(h, id, first, '1357')).status, 200);
  // An expired or older-version link is never brought back by a failed send.
  const h2 = resetHarness(), { id: b } = await lockedBucket(h2), old = await requested(h2, b);
  assert.equal((await h2.call('POST', `/b/${b}/lock/change`, { token: 'customer-token', body: { code: '2468', newCode: '3579' } })).status, 200);
  h2.failMail(true); await captureLogs(() => request(h2, b)); h2.failMail(false);
  assert.equal((await preview(h2, b, old)).body.code, 'RESET_LINK_INVALID');
  assert.equal(h2.lock(b).reset.tokenHash, undefined);
  const h3 = resetHarness(), { id: c } = await lockedBucket(h3), stale = await requested(h3, c);
  h3.tick(31 * MIN); h3.failMail(true); await captureLogs(() => request(h3, c)); h3.failMail(false);
  assert.equal((await preview(h3, c, stale)).body.code, 'RESET_LINK_INVALID');
  assert.equal(h3.lock(c).reset.tokenHash, undefined);
});

test('L3: support reset reports a half done run accurately, and a rerun with --confirm finishes it', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER, 'other-uid']);
  await wrong(h, id, 3, 'other-token');
  const out = [], print = l => out.push(l), clear = h.store.clearLockCounters;
  h.store.clearLockCounters = async () => { throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }); };
  assert.equal(await runSupportReset(['shared', id, '--confirm'], { store: h.store, print, now: h.now }), 1);
  const text = out.join('\n');
  assert.match(text, /code was removed/i); assert.match(text, /counters were not cleared/i); assert.match(text, /again with --confirm/);
  assert.ok(!/nothing (may have|was) changed/i.test(text));
  assert.equal(h.lock(id), undefined); assert.ok(h.tries(id, 'other-uid'), 'counter still there');
  h.store.clearLockCounters = clear; out.length = 0;
  assert.equal(await runSupportReset(['shared', id, '--confirm'], { store: h.store, print, now: h.now }), 0);
  assert.equal(h.tries(id, 'other-uid'), undefined);
  // A failure before any write says so.
  const { id: b } = await lockedBucket(h), real = h.store.supportResetLock; out.length = 0;
  h.store.supportResetLock = async () => { throw Object.assign(new Error('x'), { name: 'AccessDeniedException' }); };
  assert.equal(await runSupportReset(['shared', b, '--confirm'], { store: h.store, print, now: h.now }), 1);
  assert.match(out.join('\n'), /Nothing was changed/); assert.ok(h.lock(b));
  h.store.supportResetLock = real;
});

test('L5: a bucket that starts deleting between the reset\'s read and its write is not reset', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h), token = await requested(h, id);
  const version = (await preview(h, id, token)).body.ownersVersion, before = h.lock(id).hash;
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && command.constructor.name === 'TransactWriteCommand' && JSON.stringify(command.input).includes('reset-by-email')) { once = false; await h.store.markDeleting(id, h.meta(id), { stamp: h.now() }); }
    return send(command);
  };
  const r = await h.call('POST', `/b/${id}/lock/reset`, { token: 'customer-token', body: { token, newCode: '1357', ownersVersion: version } });
  assert.deepEqual([r.status, r.body.code], [404, 'BUCKET_NOT_FOUND']);
  assert.equal(h.lock(id).hash, before);
});

test('L5: acknowledging a notice that was replaced meanwhile leaves the newer notice showing', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h), token = await requested(h, id);
  h.tick(MIN); await confirm(h, id, token, '1357', { token: 'other-token' });
  const at = START + MIN, newer = START + 2 * MIN;
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    if (once && /SET #resetNotice\.#seen\.#u/.test(command.input?.UpdateExpression || '')) { once = false; const m = h.meta(id); h.dynamo.put({ ...m, resetNotice: { at: newer, by: 'support', seen: {} } }); }
    return send(command);
  };
  const r = await h.call('POST', `/b/${id}/lock/notice/ack`, { token: 'customer-token', body: { at } });
  assert.deepEqual(r.body, { resetNotice: { at: newer, by: 'support' } });
  assert.deepEqual(h.meta(id).resetNotice.seen, {});
});

test('L5: a failed send never wipes a newer link that was mailed in the meantime', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  let newer;
  h.onSend = async () => { h.failMail(false); h.tick(1); newer = await requested(h, id); h.failMail(true); };
  h.failMail(true);
  await captureLogs(() => request(h, id));
  h.failMail(false);
  assert.ok(newer);
  assert.equal((await preview(h, id, newer)).status, 200, 'the newer link survives the older send\'s failure');
});

test('L5: a request whose write landed but answered an error sends once and counts once', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  const send = h.dynamo.send.bind(h.dynamo); let once = true;
  h.dynamo.send = async command => {
    const out = await send(command);
    if (once && command.input?.UpdateExpression === 'SET #lock.#reset = :r') { once = false; throw Object.assign(new Error('lost'), { name: 'InternalServerError' }); }
    return out;
  };
  const r = await request(h, id);
  assert.equal(r.status, 202);
  assert.equal(h.mails.length, 1);
  assert.deepEqual(h.lock(id).reset.sends, [START], 'counted once');
  assert.equal((await preview(h, id, h.tokens[0])).status, 200);
});

test('L2: every failed album lock mail raises an alarm on the shared alarm topic', async () => {
  const { parse } = await import('yaml');
  const { readFileSync } = await import('node:fs');
  const tags = ['Ref', 'GetAtt', 'Sub', 'If', 'Equals', 'Not'].map(tag => [{ tag: `!${tag}`, resolve: v => v }, { tag: `!${tag}`, collection: 'seq', resolve: v => v }]).flat();
  const t = parse(readFileSync(new URL('../template.yaml', import.meta.url), 'utf8'), { customTags: tags }).Resources;
  const group = t.ApiFunction.Properties.LoggingConfig?.LogGroup;
  assert.equal(group, 'ApiFunctionLogs', 'the API function logs to a group the stack owns');
  assert.equal(t.ApiFunctionLogs.Type, 'AWS::Logs::LogGroup');
  const filter = Object.values(t).find(r => r.Type === 'AWS::Logs::MetricFilter' && r.Properties.LogGroupName === 'ApiFunctionLogs');
  assert.ok(filter, 'metric filter on the API log group');
  assert.match(filter.Properties.FilterPattern, /albumLockMailFailed/);
  const metric = filter.Properties.MetricTransformations[0];
  const alarm = Object.values(t).find(r => r.Type === 'AWS::CloudWatch::Alarm' && r.Properties.MetricName === metric.MetricName);
  assert.ok(alarm, 'alarm on that metric');
  assert.equal(alarm.Properties.Namespace, metric.MetricNamespace);
  assert.deepEqual(alarm.Properties.AlarmActions, ['AlarmTopicArn']);
  assert.deepEqual([alarm.Properties.Threshold, alarm.Properties.ComparisonOperator, alarm.Properties.TreatMissingData], [0, 'GreaterThanThreshold', 'notBreaching']);
});

test('F0: a correct fifth try does not inflate the next lockout alert', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h, '2468', [CUSTOMER]);
  assert.equal((await wrong(h, id, 4)).body.triesLeft, 1);
  assert.equal((await unlock(h, id, '2468')).status, 200);
  assert.equal(h.mails.length, 0);
  assert.equal((await wrong(h, id, 5)).body.code, 'ALBUM_LOCKED_OUT');
  assert.equal(h.mails.length, 1);
  assert.equal(h.mails[0].text, lockoutEmail({ count: 1 }).text);
  assert.equal(h.lock(id).events.filter(e => e.type === 'lockout').length, 1);
});

test('F0: a co-owner changing the code after the last wrong try is reserved preserves the lockout alert', async () => {
  const h = resetHarness(), { id } = await lockedBucket(h);
  assert.equal((await wrong(h, id, 4)).body.triesLeft, 1);
  const send = h.dynamo.send.bind(h.dynamo);
  let change;
  h.dynamo.send = async command => {
    if (command.input.TransactItems?.[0].ConditionCheck?.Key.sk === `LOCKTRY#${CUSTOMER}`) {
      h.dynamo.send = send;
      change = await h.call('POST', `/b/${id}/lock/change`, { token: 'other-token', body: { code: '2468', newCode: '1357' } });
    }
    return send(command);
  };
  assert.equal((await wrong(h, id, 1)).body.code, 'ALBUM_LOCKED_OUT');
  assert.equal(change?.status, 200);
  assert.equal(h.lock(id).events?.filter(e => e.type === 'lockout').length, 1);
  assert.equal(h.mails.length, 1);
  assert.equal(h.mails[0].text, lockoutEmail({ count: 1 }).text);
});

for (const persistent of [false, true]) {
  test(`lockout event stays 429 when TransactionConflict ${persistent ? 'exhausts retries' : 'happens once'}`, async () => {
    const h = resetHarness(), { id } = await lockedBucket(h);
    await wrong(h, id, LOCK.maxTries - 1);
    const send = h.dynamo.send.bind(h.dynamo);
    let writes = 0;
    h.dynamo.send = async command => {
      if (command.input.TransactItems?.[0].ConditionCheck?.Key.sk === `LOCKTRY#${CUSTOMER}`) {
        writes++;
        if (persistent || writes === 1) throw Object.assign(new Error('busy'), {
          name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
        });
      }
      return send(command);
    };
    const result = await wrong(h, id, 1);
    assert.equal(result.status, 429);
    assert.equal(result.body.code, 'ALBUM_LOCKED_OUT');
    assert.ok(writes > 1);
    assert.equal((h.lock(id).events || []).filter(e => e.type === 'lockout').length, persistent ? 0 : 1);
    assert.equal(h.mails.length, persistent ? 0 : 1);
    if (!persistent) assert.equal(h.mails[0].text, lockoutEmail({ count: 1 }).text);
  });
}
