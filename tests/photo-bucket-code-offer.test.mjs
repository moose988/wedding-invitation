import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { words, offerKey, shouldOfferCode, markOfferSeen } from '../photo-bucket/album-lock-copy.js';

const bucket = { id: 'album1', canUnlock: true, locked: false };
const fake = () => { const map = new Map(); return { getItem: k => map.has(k) ? map.get(k) : null, setItem: (k,v) => map.set(k,v) }; };
test('offer eligibility and per-owner per-album memory', () => {
  const storage = fake(), uid = 'owner1';
  assert.equal(shouldOfferCode({ uid, bucket, storage }), true);
  for (const b of [{ ...bucket, canUnlock: false }, { id: 'x', locked: false }, { ...bucket, locked: true }]) assert.equal(shouldOfferCode({ uid, bucket: b, storage }), false);
  assert.equal(shouldOfferCode({ uid: '', bucket, storage }), false);
  assert.equal(shouldOfferCode({ uid, bucket, storage: { getItem() { throw Error(); } } }), false);
  assert.equal(markOfferSeen({ uid, bucketId: bucket.id, storage }), true);
  assert.equal(shouldOfferCode({ uid, bucket, storage }), false);
  assert.equal(shouldOfferCode({ uid: 'owner2', bucket, storage }), true);
  assert.equal(shouldOfferCode({ uid, bucket: { ...bucket, id: 'other' }, storage }), true);
  assert.doesNotThrow(() => assert.equal(markOfferSeen({ uid, bucketId: bucket.id, storage: { setItem() { throw Error(); } } }), false));
});
test('offer copy exists in both languages without dash characters', () => {
  for (const key of ['offerTitle','offerBody','offerLater','offerHint','reminder']) for (const lang of ['en','ar']) {
    assert.equal(typeof words(lang)[key], 'string'); assert.ok(words(lang)[key]); assert.doesNotMatch(words(lang)[key], /[-–—]/);
  }
  assert.equal(offerKey('u','b'), 'photo-bucket:code-offer:v1:u:b');
});
test('owner offer is mounted in the guarded privacy UI and remembered before display', async () => {
  const app = await readFile(new URL('../photo-bucket/app.js', import.meta.url), 'utf8');
  const ui = await readFile(new URL('../photo-bucket/album-privacy.js', import.meta.url), 'utf8');
  const start = app.indexOf('function mountPrivacy()'), end = app.indexOf('const PHOTO_CALLS');
  assert.ok(start >= 0); assert.ok(end >= 0);
  const guard = app.slice(start, end);
  assert.match(guard, /function mountPrivacy\(\)\s*\{\s*if \(!online \|\| !bucket\.canUnlock \|\| !adapter\.setLock \|\| privacy\) return;/);
  const mount = guard.indexOf('mountAlbumPrivacy({'); assert.ok(mount >= 0);
  const mountEnd = guard.indexOf('});', mount); assert.ok(mountEnd >= 0);
  assert.ok(guard.slice(mount, mountEnd).includes('ownerUid'));
  assert.equal((app.match(/mountAlbumPrivacy\(/g) || []).length, 1);
  assert.ok(ui.indexOf('markOfferSeen(') >= 0); assert.ok(ui.indexOf('offer.showModal()') >= 0);
  assert.ok(ui.indexOf('markOfferSeen(') < ui.indexOf('offer.showModal()'));
  assert.match(ui, /if \(storage && shouldOfferCode\([^\n]*&& markOfferSeen\([^\n]*\)\) \{[^\n]*offer\.showModal\(\)/);
  assert.match(ui, /offer\.open && \(getBucket\(\)\.locked \|\| getBucket\(\)\.canUnlock !== true\)\) offer\.close\(\)/);
  assert.match(ui, /canUnlock !== true\)[^\n]*panel\.hidden = true/);
  assert.match(ui, /update\(\) \{ if \(getBucket\(\)\.canUnlock !== true\) panel\.hidden = true;/);
});

test('offer copy does not claim staff or admins can see photos', () => {
  for (const lang of ['en', 'ar']) {
    for (const value of Object.values(words(lang)).flat()) {
      if (typeof value === 'string') assert.doesNotMatch(value, /admins and staff can see/i);
    }
  }
  assert.doesNotMatch(words('ar').removeWarn, /مسؤولو/);
});

test('offer markup includes the expected controls in order', async () => {
  const ui = await readFile(new URL('../photo-bucket/album-privacy.js', import.meta.url), 'utf8');
  const set = ui.indexOf('id="offerSet"'), later = ui.indexOf('id="offerLater"');
  assert.ok(set >= 0 && later > set);
  for (const id of ['offerSet', 'offerLater', 'offerTitle', 'offerBody', 'offerHint']) {
    assert.ok(ui.includes(`id="${id}"`));
  }
});

test('offer dialog respects reduced motion', async () => {
  const css = await readFile(new URL('../photo-bucket/styles.css', import.meta.url), 'utf8');
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[^{]*\{[^}]*\.pb-offer-dialog/s);
});
