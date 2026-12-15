import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { checkedZip, download, photoFilename, saveToFolder } from '../photo-bucket/zip.js';

const photos = Array.from({ length: 60 }, (_, i) => ({ id: 'photo/' + i, size: 1 }));
const blob = new Blob(['x']);
function fixture() {
  const files = new Map(), reads = [], progress = [], checks = [];
  const dir = {
    async getFileHandle(name, options) {
      if (!files.has(name) && !options?.create) throw new DOMException('Missing', 'NotFoundError');
      return {
        getFile: async () => files.get(name),
        createWritable: async () => ({
          write(data) { this.data = data; },
          close() { files.set(name, this.data); }
        })
      };
    }
  };
  const args = { dir, photos, readBlob: async p => { reads.push(p); return blob; },
    check: async () => checks.push(reads.length), progress: (...args) => progress.push(args) };
  return { args, files, reads, progress, checks };
}

test('folder saves named photos, reports progress and checks access periodically', async () => {
  const { args, files, checks, progress } = fixture();
  assert.deepEqual(await saveToFolder(args), { saved: 60, skipped: 0 });
  assert.deepEqual([...files.keys()], photos.map(photoFilename));
  assert.deepEqual(progress, photos.map((_, i) => [i + 1, 60, 0]));
  assert.deepEqual(checks, [0, 25, 50, 60]);
});

test('resume skips only matching sizes', async () => {
  const { args, files, reads, progress } = fixture();
  files.set(photoFilename(photos[0]), blob);
  files.set(photoFilename(photos[1]), new Blob());
  assert.deepEqual(await saveToFolder(args), { saved: 59, skipped: 1 });
  assert.deepEqual(reads, photos.slice(1));
  assert.equal(files.get(photoFilename(photos[1])), blob);
  assert.deepEqual(progress.at(-1), [60, 60, 1]);
});

test('denial stops reads at the second check', async () => {
  const { args, reads } = fixture();
  let count = 0;
  args.check = async () => { if (++count === 2) throw new Error('locked'); };
  await assert.rejects(saveToFolder(args), /locked/);
  assert.equal(reads.length, 25);
});

test('cancellation during a read prevents the pending write', async () => {
  const { args, files } = fixture();
  const controller = new AbortController();
  args.signal = controller.signal;
  args.readBlob = async p => { if (p === photos[1]) controller.abort(); return blob; };
  await assert.rejects(saveToFolder(args), { message: 'Download cancelled.' });
  assert.equal(files.size, 1);
});

test('write failure aborts the writable', async () => {
  const { args } = fixture();
  let aborted = false;
  args.dir.getFileHandle = async () => ({
    getFile: async () => new Blob(),
    createWritable: async () => ({
      async write() { throw new Error('full'); },
      async abort() { aborted = true; }
    })
  });
  await assert.rejects(saveToFolder(args), /full/);
  assert.ok(aborted);
});

test('ZIP requires approval after the last read', async () => {
  let read = false;
  const load = async () => { read = true; return blob; };
  await assert.rejects(checkedZip([photos[0]], load, async () => {
    assert.ok(read);
    throw new Error('locked');
  }), /locked/);
  assert.ok(await checkedZip([photos[0]], load, async () => true) instanceof Blob);
});

test('owner download offers folder saving and handles locked access checks', async () => {
  const source = await readFile(new URL('../photo-bucket/app.js', import.meta.url), 'utf8');
  assert.match(source, /id="zipButton">Download all photos</);
  assert.match(source, /globalThis\.showDirectoryPicker\(/);
  assert.match(source, /PHOTO_CALLS = \[[^\]]*'checkAccess'/);
});

test('download controls guard active runs and check picker availability globally', async () => {
  const source = await readFile(new URL('../photo-bucket/app.js', import.meta.url), 'utf8');
  assert.match(source, /typeof globalThis\.showDirectoryPicker/);
  assert.match(source, /let zipRunning = false/);
  assert.match(source, /disabled = zipRunning \|\| !visible\.length/);
});

test('download resolves only after revoking its object URL', async t => {
  const revoked = [];
  let revoke, delay;
  t.mock.method(URL, 'createObjectURL', () => 'blob:test');
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { revoke = fn; delay = ms; });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else delete globalThis.document;
  });
  globalThis.document = { createElement: () => ({ click() {}, remove() {} }), body: { append() {} } };
  let resolved = false;
  const pending = download(new Blob(), 'photos.zip').then(() => { resolved = true; });
  await Promise.resolve();
  assert.equal(resolved, false);
  assert.deepEqual(revoked, []);
  assert.equal(delay, 10_000);
  revoke();
  await pending;
  assert.deepEqual(revoked, ['blob:test']);
});
