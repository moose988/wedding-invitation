import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { friendlyError } from '../photo-bucket/limits.js';

test('phone errors explain what happens to photos', () => {
  assert.equal(friendlyError({ code: 'PHONE_LIMIT_REACHED' }), 'This album has reached its phone limit, so this photo was not added. It stays on your phone. Please ask your host to make room, then press Retry.');
  assert.equal(friendlyError({ code: 'PHONE_REMOVED' }), 'This phone can no longer add photos to this album. Your earlier photos are still here. Please ask your host.');
});

test('only online admins see phone settings', () => {
  const source = readFileSync(new URL('../photo-bucket/app.js', import.meta.url), 'utf8');
  const settings = source.split('function renderSettings()')[1].split('\n}')[0];
  assert.match(settings, /online && bucket\.canAdmin\s*\?\s*`[^\x60]*id="phonesHeading"/);
});
