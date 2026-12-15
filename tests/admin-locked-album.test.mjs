import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { esc, timeText } from "../admin-api.js";

const source = readFileSync(new URL("../admin-workspace.js", import.meta.url), "utf8");
const photo = { photoId: "privateNumber", name: "privateFile", deletedId: "privateRecord" };

async function workspace(locked, restoreAllDeleted, demo = false, deletedCount = async () => ({ deleted: 2, restorable: 1 })) {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, {
      value: "", options: [{}, {}, {}], querySelector: selector => node(selector.slice(1)),
      querySelectorAll: () => [], addEventListener(type, fn) { this[type] = fn; },
      removeEventListener(type, fn) { if (this[type] === fn) delete this[type]; },
      focus() {}, showModal() { this.open = true; }, innerHTML: "", textContent: ""
    });
    return nodes.get(id);
  }
  node("bucketFilter").value = "all";
  let reads = 0;
  const adapter = { deletedCount, restoreAllDeleted, deleted: async () => { reads++; return [photo]; } };
  const bucket = { id: "album", name: "Wedding", demo, locked };
  const window = node("window"), timers = new Set();
  const document = { ...node("document"), visibilityState: "visible", getElementById: node, querySelector: () => null, createElement: () => node("dialog"), body: { append() {} } };
  // Exercise the workspace with browser imports replaced by local doubles.
  const context = { window, setInterval(fn, ms) { assert.equal(ms, 30000); timers.add(fn); return fn; }, clearInterval: fn => timers.delete(fn) };
  await runInNewContext(source.replace(/^import .*$/gm, "").replace(/^export /gm, "") +
    "\nctx = { user: {} }; buckets.rows = [bucket]; renderBuckets(); openDeletedPhotos(bucket);",
    Object.assign(context, { document, bucket, esc, timeText, bucketOverdue: () => false, skeleton: { rows: () => "" }, createOwnerAdapter: async () => adapter }));
  return { node, window, document, timers, adapter, reopen: bucket => context.openDeletedPhotos(bucket), reads: () => reads, html: () => [...nodes.values()].map(n => n.innerHTML + n.textContent).join("") };
}

test("locked cards explain privacy and deleted photos never load or render", async () => {
  const { node, reads, html } = await workspace(true, async () => ({ ...photo, restored: 1, skipped: 0, nextCursor: null }));
  assert.match(node("bucketList").innerHTML, /Locked by owner/);
  assert.match(html(), /The owner turned on an album code. Photos are hidden from QD staff./);
  assert.match(html(), /Photo names are never shown to QD staff/);
  node("restoreAll").click();
  await node("restoreConfirm").click();
  assert.equal(reads(), 0);
  assert.doesNotMatch(html(), /private|File number/);
});

test("bucket cards omit invalid counts and use singular photo", () => {
  function render(photoCount) {
    const nodes = new Map();
    function node(id) {
      if (!nodes.has(id)) nodes.set(id, { value: "", innerHTML: "", textContent: "" });
      return nodes.get(id);
    }
    node("bucketFilter").value = "all";
    node("bucketFilter").options = [{}, {}, {}];
    const bucket = { id: "a", name: "Event", usedBytes: 5, limitGb: 1, photoCount };
    runInNewContext(source.replace(/^import .*$/gm, "").replace(/^export /gm, "") +
      "\nctx = { user: {} }; buckets.rows = [bucket]; renderBuckets();",
      { document: { getElementById: node, querySelector: () => null }, window: {}, bucket, esc, timeText, bucketOverdue: () => false });
    const usage = node("bucketList").innerHTML.match(/<p class="admin-meta">0 MB of 1 GB([^<]*)<\/p>/);
    assert.ok(usage, "Expected a bucket card with storage usage");
    return usage[1].trim();
  }
  assert.equal(render(1), "· 1 photo");
  assert.equal(render(undefined), "");
  assert.equal(render(-1), "");
  assert.equal(render(2), "· 2 photos");
});

test("unlocked demos retain individual restore and refresh after bulk restore", async () => {
  const { node, reads } = await workspace(false, async () => ({ restored: 1, skipped: 0, nextCursor: null }), true);
  assert.match(node("bucketList").innerHTML, /Manage photos/);
  assert.doesNotMatch(node("bucketList").innerHTML, /Locked by owner/);
  assert.match(node("deletedList").innerHTML, /privateFile/);
  node("restoreAll").click();
  await node("restoreConfirm").click();
  assert.equal(reads(), 2);
});

test("confirmation can be cancelled and network retry resumes with counts and cursor", async () => {
  const calls = [];
  const { node } = await workspace(true, async (id, body = {}) => {
    calls.push([id, body.cursor, node("restoreAll").disabled]);
    if (calls.length === 2) throw new Error(photo.name);
    return { restored: 2, skipped: 1, nextCursor: calls.length === 1 ? "page2" : null };
  });
  node("restoreAll").click();
  node("restoreCancel").click();
  assert.equal(calls.length, 0);
  node("restoreAll").click();
  await node("restoreConfirm").click();
  assert.match(node("restoreStatus").textContent, /Restored 2, skipped 1.*resume/i);
  assert.doesNotMatch(node("restoreStatus").textContent, /private/);
  assert.equal(node("restoreAll").disabled, false);
  node("restoreAll").click();
  await node("restoreConfirm").click();
  assert.deepEqual(calls, [undefined, "page2", "page2"].map(cursor => ["album", cursor, true]));
  assert.match(node("restoreStatus").textContent, /Restored 4, skipped 2/);
});

test("frozen bucket explains how to resume", async () => {
  const { node } = await workspace(true, async () => { throw { code: "BUCKET_FROZEN" }; });
  node("restoreAll").click();
  await node("restoreConfirm").click();
  assert.match(node("restoreStatus").textContent, /This bucket is paused. Resume it first./);
  assert.equal(node("restoreAll").disabled, false);
});

async function openAdmin({ demo, locked, code, mode = "owner", showPasscode }) {
  const app = { innerHTML: "", setAttribute() {} };
  const fields = {};
  const document = {
    body: { dataset: { mode } }, getElementById: () => app, querySelectorAll: () => [],
    querySelector: selector => app.innerHTML.includes(`id="${selector.slice(1)}"`) ? (fields[selector] ??= { addEventListener() {} }) : null
  };
  const script = readFileSync(new URL("../photo-bucket/app.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace(/^export /gm, "")
    .replace("import('./auth.js')", "auth").replace("import('./adapter-api.js')", "Promise.resolve(api)")
    .replace("void boot();", "bindCommon = bindViewer = bindSort = bindOwner = mountPrivacy = renderShare = () => {}; boot();");
  let requests = 0;
  await runInNewContext(script, {
    document, showPasscode: options => showPasscode(options, requests), online: true, api: { onBusy() {} }, auth: { requireOwnerSession: async () => ({}) },
    URLSearchParams, location: { search: "?bucket=album" }, validId: String, setInterval() {},
    h: esc, dateLabel: String, friendlyError: String, skeleton: { tiles: () => "" }, THEMES: [],
    createOwnerAdapter: async () => ({
      unlock() {}, hasUnlock: () => false, get: async id => ({ id, name: "Wedding", canAdmin: !showPasscode, demo, locked, photoCount: 17, canUnlock: Boolean(showPasscode) }),
      photosPage: async () => { requests++; throw { status: code === "ALBUM_LOCKED" ? 423 : 403, code }; }
    })
  });
  return { app, document, requests };
}

test("staff see only settings and counts on direct customer links", async () => {
  for (const locked of [true, false]) for (const mode of ["owner", "poster"]) {
    const { app, requests, document } = await openAdmin({ locked, mode });
    assert.equal(requests, 0);
    assert.equal(document.querySelector("#staffCount").textContent, "17 photos in this album");
    assert.match(app.innerHTML, /id="detailsForm"/);
    assert.match(app.innerHTML, /name="theme"/);
    assert.doesNotMatch(app.innerHTML, /gallery|qrSlot|zipButton|viewer|guestLink|downloadPoster|type="file"/i);
  }
});

test("a staff denial replaces a stale gallery with a calm explanation", async () => {
  const { app, requests } = await openAdmin({ demo: true, code: "STAFF_NO_PHOTOS" });
  assert.equal(requests, 1);
  assert.match(app.innerHTML, /QD staff cannot open customer photos. Only the album owner can see them./);
  assert.doesNotMatch(app.innerHTML, /gallery|qrSlot|zipButton|viewer/i);
});

test("Manage photos keeps the demo locked screen on 423", async () => {
  const { app, requests, document } = await openAdmin({ demo: true, code: "ALBUM_LOCKED" });
  assert.equal(requests, 1);
  assert.ok(document.querySelector("#adminLocked"));
  assert.doesNotMatch(app.innerHTML, /could not open|data-photo=|id="gallery"/i);
});

test("a focus recheck clears deleted names on lock and close stops checks", async () => {
  const { node, window, document, timers, adapter } = await workspace(false, undefined, true);
  assert.match(node("deletedList").innerHTML, /privateFile/);
  const slow = Promise.withResolvers();
  document.visibilityState = "hidden";
  await document.visibilitychange();
  await [...timers][0]();
  assert.match(node("deletedList").innerHTML, /privateFile/);
  document.visibilityState = "visible";
  adapter.deleted = () => slow.promise;
  const pending = document.visibilitychange();
  await Promise.resolve();
  adapter.deleted = async () => { throw { status: 423, code: "ALBUM_LOCKED" }; };
  await window.focus();
  slow.resolve([photo]);
  await pending;
  assert.equal(node("deletedList").innerHTML, "");
  assert.match(node("deletedStatus").textContent, /locked by its owner/);
  node("deletedDialog").open = false;
  node("deletedDialog").close();
  assert.equal(timers.size, 0);
  assert.equal(document.visibilitychange, undefined);
  assert.equal(window.focus, undefined);
});

test("a delayed periodic response cannot repaint a replacement dialog", async () => {
  const { node, timers, adapter, reopen } = await workspace(false, undefined, true);
  const slow = Promise.withResolvers();
  const started = Promise.withResolvers();
  adapter.deleted = async id => {
    if (id === "other") return [{ ...photo, name: "Other file" }];
    started.resolve();
    return slow.promise;
  };
  const pending = [...timers][0]();
  await started.promise;
  await reopen({ id: "other", name: "Other", demo: true });
  slow.resolve([photo]);
  await pending;
  assert.equal(timers.size, 1);
  assert.match(node("deletedList").innerHTML, /Other file/);
  assert.doesNotMatch(node("deletedList").innerHTML, /privateFile/);
});

test("an older 423 invalidates a newer deleted photos response in the same dialog", async () => {
  const { node, window, adapter } = await workspace(false, undefined, true);
  const older = Promise.withResolvers(), newer = Promise.withResolvers();
  const requests = [older, newer];
  adapter.deleted = () => requests.shift().promise;
  const first = window.focus(), second = window.focus();
  await Promise.resolve();
  older.reject({ status: 423, code: "ALBUM_LOCKED" });
  await first;
  newer.resolve([photo]);
  await second;
  assert.equal(node("deletedList").innerHTML, "");
  assert.match(node("deletedStatus").textContent, /locked by its owner/);
});

function adminGallery() {
  const urls = new Set(), nodes = new Map(), qr = Promise.withResolvers();
  function node(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      dataset: {}, addEventListener(type, fn) { this["on" + type] = fn; },
      querySelector: node, setAttribute() {}, showModal() { this.open = true; },
      close() { this.open = false; }
    });
    return nodes.get(selector);
  }
  const app = node("#app"), viewer = node("#viewer"), window = node("window");
  const document = {
    body: { dataset: { mode: "owner" } }, visibilityState: "visible", getElementById: () => app,
    querySelectorAll: () => viewer.open ? [viewer] : [],
    querySelector(selector) {
      if (selector === "dialog[open]") return viewer.open ? viewer : null;
      if (!app.innerHTML && selector === "#adminLocked") return null;
      if (app.innerHTML) return app.innerHTML.includes(`id="${selector.slice(1)}"`) ? node(selector) : null;
      return node(selector);
    }
  };
  const adapterDouble = { image: async () => ({}), get: async () => ({ locked: true, canUnlock: false }) };
  const script = readFileSync(new URL("../photo-bucket/app.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace(/^export /gm, "")
    .replace("void boot();", `
      bucket = { id: "album", canAdmin: true, demo: true, locked: false, canUnlock: false };
      adapter = adapterDouble;
      photos = [{ id: "one" }];
      galleryUrls.push("thumbnail");
      syncDetails = () => {};
      refreshGallery = () => { throw Error("unexpected gallery refresh"); };
      bindCommon();
      bindOwner();
      ({ autoRefresh, showAdminLocked, openViewer, renderShare });
    `);
  urls.add("thumbnail");
  const handlers = runInNewContext(script, {
    document, window, adapterDouble, guestUrl: () => "guest", qrCanvas: () => qr.promise, online: true, h: esc, friendlyError: String,
    runFromEvent: (_, work) => work(),
    URL: { createObjectURL() { urls.add("full"); return "full"; }, revokeObjectURL: url => urls.delete(url) }
  });
  return { ...handlers, document, viewer, window, urls, adapterDouble, node, qr };
}

test("the sixth metadata tick locks an open admin viewer and releases all URLs", async () => {
  const { autoRefresh, openViewer, viewer, document, urls } = adminGallery();
  await openViewer("one");
  assert.equal(viewer.open, true);
  assert.equal(urls.size, 2);
  for (let i = 0; i < 6; i++) autoRefresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(document.querySelector("#adminLocked"));
  assert.equal(viewer.open, false);
  viewer.onclose(); // Native close events arrive after the dialog has been removed.
  assert.equal(urls.size, 0);
});

test("focus detects a lock before refreshing the admin gallery", async () => {
  const { window, document } = adminGallery();
  await window.onfocus();
  assert.ok(document.querySelector("#adminLocked"));
});

test("viewer close and failed delete tolerate a removed admin gallery", async () => {
  const { openViewer, viewer, urls, adapterDouble, node, showAdminLocked } = adminGallery();
  await openViewer("one");
  const pending = Promise.withResolvers();
  adapterDouble.delete = () => pending.promise;
  const deleting = node("#deleteConfirm").onclick();
  showAdminLocked();
  pending.reject({ code: "ALBUM_LOCKED" });
  await deleting;
  viewer.onclose();
  assert.equal(urls.size, 0);
});

test("unlocked customer cards open settings and restore without listing photos", async () => {
  const { node, reads, html } = await workspace(false, async () => ({ restored: 1, skipped: 0 }));
  assert.match(node("bucketList").innerHTML, />Settings</);
  assert.doesNotMatch(html(), /Manage photos|privateFile/);
  node("restoreAll").click();
  await node("restoreConfirm").click();
  assert.equal(reads(), 0);
  assert.match(html(), /Photo names are never shown to QD staff/);
});

test("an owner lock while the final ZIP image is being read prevents download", async () => {
  const { makeZip, checkedZip, saveToFolder, splitZipParts, zipPartName } = await import("../photo-bucket/zip.js");
  const started = Promise.withResolvers(), bytes = Promise.withResolvers();
  const downloads = [], button = { addEventListener(type, fn) { this[type] = fn; } };
  const status = { querySelector: () => null };
  const document = {
    body: { dataset: { mode: "owner" } }, getElementById: () => ({}), querySelectorAll: () => [],
    querySelector: selector => ({ "#zipButton": button, "#zipStatus": status })[selector]
  };
  const script = readFileSync(new URL("../photo-bucket/app.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace(/^export /gm, "").replace("void boot();", `
      bucket = { id: "album", canUnlock: true };
      photos = [{ id: "last", size: 1 }];
      adapter = { image: async () => ({ size: 1, arrayBuffer() { started.resolve(); return bytes.promise; } }) };
      bindOwner();
      hideGalleryForLock;
    `);
  const lock = runInNewContext(script, {
    document, online: true, started, bytes, makeZip, checkedZip, saveToFolder, splitZipParts, zipPartName,
    runFromEvent: (_, work) => work(), friendlyError: String, download: blob => downloads.push(blob)
  });
  const pending = button.click();
  await started.promise;
  lock();
  bytes.resolve(new ArrayBuffer(1));
  await pending;
  assert.equal(downloads.length, 0);
  assert.match(status.textContent, /cancelled/);
});

test("a demo pause response reporting a lock clears the gallery even while QR creation is pending", async () => {
  const { adapterDouble, node, document, qr, renderShare, urls } = adminGallery();
  const pending = renderShare();
  adapterDouble.setPaused = async () => ({ demo: true, canAdmin: true, locked: true, paused: true });
  await node("#pauseButton").onclick();
  qr.reject(new Error("late failure"));
  await pending;
  assert.ok(document.querySelector("#adminLocked"));
  assert.equal(urls.size, 0);
});

test("blind counts refresh after a locked restore and disable an empty album", async () => {
  let deleted = 1;
  const { node, html, reads } = await workspace(true, async () => {
    deleted = 0;
    return { restored: 1, skipped: 0 };
  }, false, async () => ({ ...photo, deleted, restorable: deleted }));
  assert.equal(node("deletedStatus").textContent, "1 deleted photo. 1 can be brought back.");
  node("restoreAll").click();
  await node("restoreConfirm").click();
  assert.equal(node("deletedStatus").textContent, "No deleted photos to bring back.");
  assert.equal(node("restoreAll").disabled, true);
  assert.equal(reads(), 0);
  assert.doesNotMatch(html(), /private/);
});

test("locked demo staff see the bucket count without a photo request", async () => {
  const { app, requests } = await openAdmin({ demo: true, locked: true });
  assert.equal(requests, 0);
  assert.match(app.innerHTML, /17 photos in this album/);
});

test("the locked owner keypad receives the bucket count before any photo request", async () => {
  const shown = Promise.withResolvers();
  const pending = openAdmin({ locked: true, showPasscode: (options, requests) => {
    shown.resolve([options.photoCount, requests]);
    return new Promise(() => {});
  } });
  assert.deepEqual(await Promise.race([shown.promise, pending]), [17, 0]);
});
