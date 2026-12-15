import { BatchGetCommand, BatchWriteCommand, DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

// Single table, every item partitioned by bucket:
//   BUCKET#<id> / META            settings, owners set. Never written by a photo commit.
//   BUCKET#<id> / COUNTER#<nn>    byte counter shard: free, bytes, photos, backupBytes, state.
//   BUCKET#<id> / PHOTO#<pid>     visible photo.
//   BUCKET#<id> / DELETED#<pid>.<u> audit record of a photo an owner or admin deleted. Kept until the bucket goes.
//   BUCKET#<id> / TOMB#<pid>.<u>  short-lived marker of a guest's permanent delete, so the sweep can repeat the purge.
//   BUCKET#<id> / OWNER#<uid>     owner edge, one per owner, so GSI1 can list a uid's buckets.
//   BUCKET#<id> / RATE#...        guest-token rate windows, removed by TTL.
//   BUCKET#<id> / LOCKTRY#<uid>   album code tries and lockouts of one account on this bucket.
//   UID#<uid> / LOCKBUDGET        album code tries of one account across all buckets in the last 24 hours, removed by TTL.
//   BUCKET#<id> / LOCKCEILING     album code tries on this bucket by every account but the setter, in the last 24 hours.
//   BUCKET#<id> / LOCKALERT#<kind> when the last alert email of that kind went to the album owner (one an hour).
//   BUCKET#<id> / LOCKAUDIT#<t>#<r> a support reset of the album code (scripts/album-lock-support-reset.mjs).
// GSI1 (all attributes): OWNER#<uid> and ALL list buckets; BUCKET#<id>#C#<contributor> lists one guest's photos.
// GSI2 (sparse): DEMO lists demos by expiry; PURGE lists buckets an admin deleted; PHOTOPURGE lists tombstones by due
// time; BACKUP#<id> lists photos without a backup yet, deleted ones included.
// GSI3 (sparse, keys only): FAILED lists every failed backup across all buckets.
//
// The size cap: limitBytes = sum(free) + sum(bytes), always. Each shard holds an allowance and spends it under the
// condition free >= delta inside the commit transaction, so the cap cannot be exceeded at all, by any number of writers.
export const SHARDS = 32, DEMO_SHARDS = 4, TOMB_GRACE_MS = 5 * 60 * 1000;
// The API invocation and its S3 requests must have stopped before the sweep claims an attempt.
export const SONG_CLEANUP_GRACE_MS = 5 * 60 * 1000;
const pk = id => `BUCKET#${id}`;
const metaKey = id => ({ pk: pk(id), sk: 'META' });
const shardKey = (id, n) => ({ pk: pk(id), sk: `COUNTER#${String(n).padStart(2, '0')}` });
const photoKey = (id, pid) => ({ pk: pk(id), sk: `PHOTO#${pid}` });
const songAttemptKey = (eventId, revision) => ({ pk: `EVENT#${eventId}`, sk: `SONGATTEMPT#${revision}` });
const lockTryKey = (id, uid) => ({ pk: pk(id), sk: `LOCKTRY#${uid}` });
const budgetKey = uid => ({ pk: `UID#${uid}`, sk: 'LOCKBUDGET' });
const ceilingKey = id => ({ pk: pk(id), sk: 'LOCKCEILING' });
const alertKey = (id, kind) => ({ pk: pk(id), sk: `LOCKALERT#${kind}` });
const entryAt = e => Number(e.slice(0, 13));
const liveEntries = (item, now, dayMs) => (item?.spent || []).filter(e => entryAt(e) > now - dayMs).sort();
// Appends to lock.events (the last 20), under a condition on the sequence just read, so two appends never lose one.
const lockEvent = (lock, event) => ({
  cond: lock.eventSeq === undefined ? 'attribute_exists(#lock) AND attribute_not_exists(#lock.#eventSeq)' : '#lock.#eventSeq = :seq',
  values: { ':ev': [...(lock.events || []), event].slice(-20), ':seq1': (lock.eventSeq || 0) + 1, ...(lock.eventSeq === undefined ? {} : { ':seq': lock.eventSeq }) },
});
const stamp13 = t => String(t).padStart(13, '0');
// Who may use an album code. A lock written before lock.owners existed (fix round 1) names only its setter.
export const lockHolders = lock => lock?.owners ?? (lock?.setBy ? { [lock.setBy]: lock.setAt ?? 0 } : {});
// Check the same holder and version at both try reservation and final mutation.
function holderCondition(lock, uid) {
  const legacy = !lock.owners;
  return {
    ConditionExpression: legacy
      ? '#lock.#version = :v AND attribute_not_exists(#lock.#lockOwners) AND #lock.#setBy = :u'
      : '#lock.#version = :v AND attribute_exists(#lock.#lockOwners.#u)',
    ExpressionAttributeNames: { '#lock': 'lock', '#version': 'version', '#lockOwners': 'owners', ...(legacy ? { '#setBy': 'setBy' } : { '#u': uid }) },
    ExpressionAttributeValues: { ':v': lock.version, ...(legacy ? { ':u': uid } : {}) },
  };
}
const HIDDEN = new Set(['pk', 'sk', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk', 'gsi3pk', 'gsi3sk', 'gsi4pk', 'gsi4sk', 'ttl']);
const strip = item => { if (!item) return item; const out = {}; for (const [k, v] of Object.entries(item)) if (!HIDDEN.has(k)) out[k] = v instanceof Set ? [...v] : v; return out; };
// Every attribute is aliased as #name, so reserved words can never break an expression.
const names = (...parts) => { const used = [...new Set(parts.filter(Boolean).join(' ').match(/#\w+/g) || [])]; return used.length ? Object.fromEntries(used.map(t => [t, t.slice(1)])) : undefined; };

const BUSY_NAMES = new Set(['ProvisionedThroughputExceededException', 'ThrottlingException', 'RequestLimitExceeded', 'TransactionInProgressException', 'TransactionConflictException', 'InternalServerError', 'ServiceUnavailable']);
const BUSY_REASONS = new Set(['TransactionConflict', 'ProvisionedThroughputExceeded', 'ThrottlingError', 'RequestLimitExceeded', 'TransactionInProgress']);
const conflict = (error, failed = [], reason) => Object.assign(new Error('conflict'), { conflict: true, failed, reason, cause: error });
const busy = error => Object.assign(new Error('busy'), { busy: true, cause: error });
// TransactionConflict means another writer held the item right now, so it is retried. It is never a client error.
export function classify(error) {
  if (error?.name === 'ConditionalCheckFailedException') return conflict(error);
  if (BUSY_NAMES.has(error?.name)) return busy(error);
  if (error?.name === 'TransactionCanceledException') {
    const reasons = error.CancellationReasons || [];
    const failed = reasons.flatMap((r, i) => (r.Code === 'ConditionalCheckFailed' ? [i] : []));
    if (failed.length) return conflict(error, failed);
    if (reasons.some(r => BUSY_REASONS.has(r.Code))) return busy(error);
  }
  return error;
}

const failedKeys = (bucketId, photo) => ({ gsi3pk: 'FAILED', gsi3sk: `${bucketId}#${stamp13(photo.createdAt)}#${photo.id}` });
const unbackedKeys = (bucketId, photo) => (photo.backupState === 'done' ? {} : { gsi2pk: `BACKUP#${bucketId}`, gsi2sk: `${photo.backupState || 'pending'}#${stamp13(photo.createdAt)}#${photo.id}`, ...(photo.backupState === 'failed' ? failedKeys(bucketId, photo) : {}) });
export function photoItem(bucketId, photo) {
  return { ...photoKey(bucketId, photo.id), ...photo, gsi1pk: `${pk(bucketId)}#C#${photo.contributorId}`, gsi1sk: `${stamp13(photo.createdAt)}#${photo.id}`, gsi4pk: `${pk(bucketId)}#P`, gsi4sk: `${stamp13(photo.createdAt)}#${photo.id}`, ...unbackedKeys(bucketId, photo) };
}
// All items of a new bucket. The opening balance is split evenly between shards.
export function bucketItems(meta, { usedBytes = 0, photoCount = 0, backupBytes = 0 } = {}) {
  const { bucketId: id, owners = [], shards, limitBytes } = meta, listKey = `${stamp13(meta.createdAt)}#${id}`;
  const free = limitBytes - usedBytes, each = Math.floor(free / shards);
  const state = meta.frozen || meta.status === 'deleting' ? 'closed' : meta.paused ? 'paused' : 'open';
  const { owners: _drop, ...rest } = meta;
  return [
    { ...metaKey(id), ...rest, ...(owners.length ? { owners: new Set(owners) } : {}), gsi1pk: 'ALL', gsi1sk: listKey, ...(meta.demo ? { gsi2pk: 'DEMO', gsi2sk: `${stamp13(meta.expiresAt)}#${id}` } : {}) },
    ...Array.from({ length: shards }, (_, n) => ({ ...shardKey(id, n), free: each + (n === 0 ? free - each * shards : 0), bytes: n === 0 ? usedBytes : 0, photos: n === 0 ? photoCount : 0, backupBytes: n === 0 ? backupBytes : 0, state })),
    ...owners.map(uid => ownerEdge(id, uid, listKey)),
  ];
}
const ownerEdge = (id, uid, listKey) => ({ pk: pk(id), sk: `OWNER#${uid}`, uid, gsi1pk: `OWNER#${uid}`, gsi1sk: listKey });
const stateOf = m => (m.frozen || m.status === 'deleting' ? 'closed' : m.paused ? 'paused' : 'open');
const encodeCursor = (lek, fixed) => { if (!lek) return null; const rest = { ...lek }; for (const k of Object.keys(fixed)) delete rest[k]; return Buffer.from(JSON.stringify(rest)).toString('base64url'); };
// A cursor only ever carries the position. The partition is re-applied here, so no cursor can read another bucket.
function decodeCursor(cursor, fixed, allowed, check = () => true) {
  if (!cursor) return undefined;
  const bad = () => Object.assign(new Error('bad cursor'), { invalidCursor: true });
  let parsed;
  try { parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString()); } catch { throw bad(); }
  if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).length !== allowed.length) throw bad();
  for (const k of allowed) if (typeof parsed[k] !== 'string' || !parsed[k] || parsed[k].length > 400) throw bad();
  if (!check(parsed)) throw bad();
  return { ...parsed, ...fixed };
}

export function createStore({ client, table, random = Math.random, sleep = ms => new Promise(r => setTimeout(r, ms)), attempts = 10 }) {
  // Full jitter: writers that collided once must not collide again on the same schedule.
  const backoff = attempt => sleep(random() * Math.min(400, 20 * 2 ** attempt));
  const once = async command => { try { return await client.send(command); } catch (error) { throw classify(error); } };
  async function send(command) {
    for (let attempt = 0; ; attempt++) {
      try { return await once(command); }
      catch (error) { if (!error.busy || attempt >= attempts - 1) throw error; await backoff(attempt); }
    }
  }
  const pickShard = count => Math.floor(random() * count);

  async function readCounters(id, { consistent = false } = {}) {
    const items = []; let ExclusiveStartKey;
    do {
      const page = await send(new QueryCommand({ TableName: table, KeyConditionExpression: '#pk = :p AND begins_with(#sk, :c)', ExpressionAttributeNames: names('#pk #sk'), ExpressionAttributeValues: { ':p': pk(id), ':c': 'COUNTER#' }, ConsistentRead: consistent, ExclusiveStartKey }));
      items.push(...page.Items); ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    const sum = field => items.reduce((total, s) => total + (s[field] || 0), 0);
    return { freeBytes: sum('free'), usedBytes: sum('bytes'), photoCount: sum('photos'), backupBytes: sum('backupBytes'), state: items.some(s => s.state === 'closed') ? 'closed' : items.some(s => s.state === 'paused') ? 'paused' : 'open', shards: items.map(s => ({ n: Number(s.sk.slice(8)), free: s.free })) };
  }
  const shardUpdate = (id, n, { delta = 0, photos = 0, backup = 0, allow = 'any' }) => {
    const conds = ['attribute_exists(#pk)'], values = { ':d': delta, ':f': 0 - delta, ':n': photos, ':b': backup };
    if (delta > 0) conds.push('#free >= :d');
    if (allow === 'open') { conds.push('#state = :open'); values[':open'] = 'open'; }
    if (allow === 'live') { conds.push('#state <> :closed'); values[':closed'] = 'closed'; }
    const ConditionExpression = conds.join(' AND '), UpdateExpression = 'ADD #free :f, #bytes :d, #photos :n, #backupBytes :b';
    return { TableName: table, Key: shardKey(id, n), UpdateExpression, ConditionExpression, ExpressionAttributeNames: names(ConditionExpression, UpdateExpression), ExpressionAttributeValues: values };
  };
  // Move spare allowance into one shard when no single shard can pay. Only happens near the cap.
  async function consolidate(id, shards, need) {
    const sorted = [...shards].sort((a, b) => b.free - a.free), [target, ...donors] = sorted;
    let short = need - target.free; const moves = [];
    for (const d of donors) { if (short <= 0) break; const take = Math.min(d.free, short); if (take > 0) { moves.push({ n: d.n, take }); short -= take; } }
    if (short > 0 || !moves.length) return;
    const change = (n, amount, guard) => ({ Update: { TableName: table, Key: shardKey(id, n), UpdateExpression: 'ADD #free :a', ExpressionAttributeNames: { '#free': 'free' }, ExpressionAttributeValues: { ':a': amount, ...(guard ? { ':g': guard } : {}) }, ...(guard ? { ConditionExpression: '#free >= :g' } : {}) } });
    await once(new TransactWriteCommand({ TransactItems: [change(target.n, moves.reduce((t, m) => t + m.take, 0)), ...moves.map(m => change(m.n, 0 - m.take, m.take))] })).catch(error => { if (!error.conflict && !error.busy) throw error; });
  }
  // Runs items + one shard update as a transaction. Each try picks another shard, which is what makes contention fade.
  // A failed shard condition is explained from the counters: closed, paused, truly full, or spare bytes elsewhere.
  async function withShard(id, shardCount, charge, items) {
    const at = items.length; let shard = pickShard(shardCount);
    for (let attempt = 0; attempt < attempts; attempt++) {
      try { await once(new TransactWriteCommand({ TransactItems: [...items, { Update: shardUpdate(id, shard, charge) }] })); return; }
      catch (error) {
        if (error.busy) { await backoff(attempt); shard = pickShard(shardCount); continue; }
        if (!error.conflict) throw error;
        if (error.failed.some(i => i !== at)) throw conflict(error, error.failed, 'item');
        const c = await readCounters(id, { consistent: true });
        if (!c.shards.length) throw conflict(error, error.failed, 'gone');
        if (c.state === 'closed' && charge.allow !== 'any') throw conflict(error, error.failed, 'closed');
        if (c.state === 'paused' && charge.allow === 'open') throw conflict(error, error.failed, 'paused');
        const delta = charge.delta || 0;
        if (delta > 0 && c.freeBytes < delta) throw conflict(error, error.failed, 'full');
        const able = c.shards.filter(s => s.free >= delta);
        if (able.length) shard = able[pickShard(able.length)].n;
        else { await consolidate(id, c.shards, delta); await backoff(attempt); }
      }
    }
    throw busy(new Error('transaction retries exhausted'));
  }
  // A tombstone outlives any backup already running (function timeout 120 s), so the sweep's second purge catches a late copy.
  const tombItem = (id, photo, stamp) => { const tombId = `${photo.id}.${photo.uploadId}`; return { pk: pk(id), sk: `TOMB#${tombId}`, gsi2pk: 'PHOTOPURGE', gsi2sk: `${stamp13(stamp + TOMB_GRACE_MS)}#${id}#${tombId}` }; };
  const deletedKey = (id, deletedId) => ({ pk: pk(id), sk: `DELETED#${deletedId}` });
  const removeLive = photo => ({ TableName: table, Key: photoKey(photo.bucketId, photo.id), ConditionExpression: '#revision = :r AND #backupState = :s', ExpressionAttributeNames: { '#revision': 'revision', '#backupState': 'backupState' }, ExpressionAttributeValues: { ':r': photo.revision, ':s': photo.backupState } });
  async function query({ keyExpr, values, index, limit, cursor, fixed, allowed, check, forward = true, consistent = false, project }) {
    const start = decodeCursor(cursor, fixed, allowed, check);
    try {
      const page = await send(new QueryCommand({ TableName: table, ...(index ? { IndexName: index } : {}), KeyConditionExpression: keyExpr, ExpressionAttributeNames: names(keyExpr, project), ExpressionAttributeValues: values, Limit: limit, ExclusiveStartKey: start, ScanIndexForward: forward, ConsistentRead: index ? undefined : consistent, ...(project ? { ProjectionExpression: project } : {}) }));
      return { items: page.Items, nextCursor: encodeCursor(page.LastEvaluatedKey, fixed) };
    } catch (error) { if (cursor && error?.name === 'ValidationException') throw Object.assign(new Error('bad cursor'), { invalidCursor: true }); throw error; }
  }
  const setFields = (Key, fields, extraCond) => {
    const list = Object.keys(fields), UpdateExpression = 'SET ' + list.map(n => `#${n} = :${n}`).join(', ');
    const ConditionExpression = ['attribute_exists(#pk)', extraCond].filter(Boolean).join(' AND ');
    return { TableName: table, Key, UpdateExpression, ConditionExpression, ExpressionAttributeNames: names(UpdateExpression, ConditionExpression), ExpressionAttributeValues: { ...Object.fromEntries(list.map(n => [`:${n}`, fields[n]])), ...(extraCond?.includes(':deleting') ? { ':deleting': 'deleting' } : {}) }, ReturnValues: 'ALL_NEW' };
  };
  // Flip every shard one by one, not in one transaction: a 32-item transaction would lose to live commits again and
  // again at peak. The caller's response is only sent after all flips finished, so "paused" is true once it returns.
  const setShardStates = (id, count, state) => Promise.all(Array.from({ length: count }, (_, n) => send(new UpdateCommand({ TableName: table, Key: shardKey(id, n), UpdateExpression: 'SET #state = :s', ConditionExpression: 'attribute_exists(#pk)', ExpressionAttributeNames: names('#state #pk'), ExpressionAttributeValues: { ':s': state } })).catch(error => { if (!error.conflict) throw error; })));

  const getItem = Key => send(new GetCommand({ TableName: table, Key, ConsistentRead: true })).then(r => r.Item);
  // The caller's own counters, and the bucket's ceiling unless the caller set the code (they are never limited by it).
  async function getLockState(id, uid, { ceiling = true } = {}) {
    const [tries, budget, shared] = await Promise.all([getItem(lockTryKey(id, uid)), getItem(budgetKey(uid)), ceiling ? getItem(ceilingKey(id)) : undefined]);
    return { tries, budget, ceiling: shared };
  }
  // Rewrites META under a condition built from a fresh read, until it holds. `plan(meta)` returns the update, or null.
  async function metaLoop(id, plan) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const meta = await getItem(metaKey(id)), next = plan(meta);
      if (!next) return;
      try { await send(new TransactWriteCommand({ TransactItems: next })); return; }
      catch (error) { if (!error.conflict || !meta || meta.status === 'deleting') throw error; } // changed meanwhile: plan again
    }
    throw busy(new Error('owner change retries exhausted'));
  }

  return {
    readCounters,
    async getMeta(id, { consistent = false } = {}) { const { Item } = await send(new GetCommand({ TableName: table, Key: metaKey(id), ConsistentRead: consistent })); return strip(Item); },
    async getMetas(ids) {
      if (!ids.length) return [];
      const found = new Map(); let Keys = ids.map(metaKey);
      for (let attempt = 0; Keys?.length; attempt++) {
        const { Responses, UnprocessedKeys } = await send(new BatchGetCommand({ RequestItems: { [table]: { Keys, ConsistentRead: true } } }));
        for (const item of Responses?.[table] || []) found.set(item.bucketId, strip(item));
        Keys = UnprocessedKeys?.[table]?.Keys;
        if (Keys?.length) { if (attempt >= attempts) throw busy(new Error('batch get')); await backoff(attempt); }
      }
      return ids.map(id => found.get(id)).filter(Boolean);
    },
    createBucket: meta => send(new TransactWriteCommand({ TransactItems: bucketItems(meta).map((Item, i) => ({ Put: { TableName: table, Item, ...(i === 0 ? { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } } : {}) } })) })),
    async updateMeta(id, fields) { const { Attributes } = await send(new UpdateCommand(setFields(metaKey(id), fields, '#status <> :deleting'))); return strip(Attributes); },
    // Pause and freeze: META for readers, then every shard so the commit transaction sees it without touching META.
    async setState(id, fields) {
      const { Attributes } = await send(new UpdateCommand(setFields(metaKey(id), fields, '#status <> :deleting')));
      await setShardStates(id, Attributes.shards, stateOf(Attributes));
      return strip(Attributes);
    },
    // Keeps limit = sum(free) + sum(bytes): the difference goes in or out of shard allowances in the same transaction.
    async setLimit(id, meta, limitBytes, limitGb, stamp) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const c = await readCounters(id, { consistent: true }), delta = limitBytes - meta.limitBytes;
        if (delta < 0 && c.freeBytes < -delta) throw conflict(null, [], 'below');
        const sorted = [...c.shards].sort((a, b) => (delta > 0 ? a.free - b.free : b.free - a.free)); const moves = [];
        if (delta > 0) { const parts = sorted.slice(0, 4), each = Math.floor(delta / parts.length); parts.forEach((s, i) => moves.push({ n: s.n, amount: each + (i === 0 ? delta - each * parts.length : 0) })); }
        else { let left = -delta; for (const s of sorted) { if (left <= 0) break; const take = Math.min(s.free, left); if (take > 0) { moves.push({ n: s.n, amount: 0 - take, guard: take }); left -= take; } } }
        const metaCond = '#limitBytes = :old AND #status <> :deleting', metaSet = 'SET #limitBytes = :new, #limitGb = :gb, #updatedAt = :t';
        try {
          await once(new TransactWriteCommand({ TransactItems: [
            { Update: { TableName: table, Key: metaKey(id), UpdateExpression: metaSet, ConditionExpression: metaCond, ExpressionAttributeNames: names(metaSet, metaCond), ExpressionAttributeValues: { ':old': meta.limitBytes, ':new': limitBytes, ':gb': limitGb, ':t': stamp, ':deleting': 'deleting' } } },
            ...moves.map(m => ({ Update: { TableName: table, Key: shardKey(id, m.n), UpdateExpression: 'ADD #free :a', ConditionExpression: m.guard ? '#free >= :g' : 'attribute_exists(#free)', ExpressionAttributeNames: { '#free': 'free' }, ExpressionAttributeValues: { ':a': m.amount, ...(m.guard ? { ':g': m.guard } : {}) } } })),
          ] }));
          return strip((await send(new GetCommand({ TableName: table, Key: metaKey(id), ConsistentRead: true }))).Item);
        } catch (error) { if (!error.busy && !error.conflict) throw error; if (error.conflict && error.failed.includes(0)) throw conflict(error, error.failed, 'stale'); await backoff(attempt); }
      }
      throw busy(new Error('set limit retries exhausted'));
    },
    // While an album has a code, an owner added later gets no right to it (they are not in lock.owners) and the addition is
    // recorded in lock.events for a notice. Removing an owner also takes them out of lock.owners, so being added again
    // later never brings the right back.
    // Answers { recorded: true } when the addition was recorded on a lock, for the owner's alert email.
    async addOwner(id, meta, uid, stamp) {
      let recorded = false;
      await metaLoop(id, current => {
        const lock = current?.lock, fresh = lock && !current.owners?.has?.(uid);
        const ev = fresh ? lockEvent(lock, { type: 'owner-added-after-lock', uid, at: stamp }) : null;
        recorded = Boolean(ev);
        const u = `ADD #owners :o, #ownersRev :one SET #updatedAt = :t${ev ? ', #lock.#events = :ev, #lock.#eventSeq = :seq1' : ''}`;
        const c = `attribute_exists(#pk) AND #status <> :deleting AND ${ev ? ev.cond : lock ? 'attribute_exists(#lock)' : 'attribute_not_exists(#lock)'}`;
        return [
          { Update: { TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':o': new Set([uid]), ':one': 1, ':t': stamp, ':deleting': 'deleting', ...(ev ? ev.values : {}) } } },
          { Put: { TableName: table, Item: ownerEdge(id, uid, `${stamp13(meta.createdAt)}#${id}`) } },
        ];
      });
      return { recorded };
    },
    // A lock from before lock.owners existed gets the map written out here (its setter, minus the one removed), so the
    // removal sticks the same way.
    removeOwner(id, uid, stamp) {
      return metaLoop(id, current => {
        const lock = current?.lock, legacy = Boolean(lock) && !lock.owners;
        const { [uid]: gone, ...kept } = lockHolders(lock), holds = !legacy && gone !== undefined;
        const lockPart = legacy ? ', #lock.#lockOwners = :kept' : '', drop = holds ? ' REMOVE #lock.#lockOwners.#u' : '';
        const u = `DELETE #owners :o ADD #ownersRev :one SET #updatedAt = :t${lockPart}${drop}`;
        const c = `attribute_exists(#pk) AND #status <> :deleting AND ${legacy ? 'attribute_exists(#lock) AND attribute_not_exists(#lock.#lockOwners)' : holds ? 'attribute_exists(#lock.#lockOwners.#u)' : 'attribute_not_exists(#lock.#lockOwners.#u)'}`;
        return [
          { Update: { TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: { ...names(u, c), '#lockOwners': 'owners', ...(legacy ? {} : { '#u': uid }) }, ExpressionAttributeValues: { ':o': new Set([uid]), ':one': 1, ':t': stamp, ':deleting': 'deleting', ...(legacy ? { ':kept': kept } : {}) } } },
          { Delete: { TableName: table, Key: { pk: pk(id), sk: `OWNER#${uid}` } } },
        ];
      });
    },
    // GSI1: one uid's buckets, or all of them for an admin (uid null), newest first.
    async listBuckets({ uid, limit, cursor }) {
      const fixed = { gsi1pk: uid ? `OWNER#${uid}` : 'ALL' };
      const page = await query({ index: 'GSI1', keyExpr: '#gsi1pk = :p', values: { ':p': fixed.gsi1pk }, limit, cursor, fixed, allowed: ['gsi1sk', 'pk', 'sk'], check: k => k.pk.startsWith('BUCKET#'), forward: false });
      return { ids: page.items.map(i => i.pk.slice(7)), nextCursor: page.nextCursor };
    },
    async getPhoto(id, pid) { const { Item } = await send(new GetCommand({ TableName: table, Key: photoKey(id, pid), ConsistentRead: true })); return strip(Item); },
    // Upload time order, newest first unless oldest is asked for: by contributor through GSI1, the whole bucket through
    // GSI4. Nothing is read and then filtered in memory. GSIs are eventually consistent, so a new photo can take a moment.
    async listPhotos(id, { contributorId, limit, cursor, order = 'newest' }) {
      const forward = order === 'oldest';
      const page = contributorId
        ? await query({ index: 'GSI1', keyExpr: '#gsi1pk = :p', values: { ':p': `${pk(id)}#C#${contributorId}` }, limit, cursor, forward, fixed: { gsi1pk: `${pk(id)}#C#${contributorId}`, pk: pk(id) }, allowed: ['gsi1sk', 'sk'], check: k => k.sk.startsWith('PHOTO#') })
        : await query({ index: 'GSI4', keyExpr: '#gsi4pk = :p', values: { ':p': `${pk(id)}#P` }, limit, cursor, forward, fixed: { gsi4pk: `${pk(id)}#P`, pk: pk(id) }, allowed: ['gsi4sk', 'sk'], check: k => k.sk.startsWith('PHOTO#') });
      return { items: page.items.map(strip), nextCursor: page.nextCursor };
    },
    async commitPhoto({ bucketId: id, shards, photo, previous, stamp }) {
      // Checking backupState too keeps backupBytes exact: if the old photo's backup finished meanwhile, its size is re-read.
      const put = { TableName: table, Item: photoItem(id, photo), ConditionExpression: previous ? '#revision = :prev AND #backupState = :bs' : 'attribute_not_exists(#sk)', ExpressionAttributeNames: previous ? { '#revision': 'revision', '#backupState': 'backupState' } : { '#sk': 'sk' }, ...(previous ? { ExpressionAttributeValues: { ':prev': previous.revision, ':bs': previous.backupState } } : {}) };
      const items = [{ Put: put }];
      if (previous) {
        items.push({ Put: { TableName: table, Item: tombItem(id, previous, stamp) } });
        if (previous.restoredFromBackup) items.push({ Delete: { TableName: table, Key: deletedKey(id, `${previous.id}.${previous.uploadId}`) } });
      }
      const charge = { delta: photo.bytes - (previous?.bytes || 0), photos: previous ? 0 : 1, backup: 0 - (previous?.backupSize || 0), allow: previous ? 'live' : 'open' };
      await withShard(id, shards, charge, items);
    },
    // Rule for guests: the record goes and the quota is released in one transaction, with a tombstone so the file purge
    // that follows can be repeated. No other trace stays, not even an audit record from an earlier owner delete.
    purgePhoto: ({ bucketId: id, shards, photo, stamp }) => withShard(id, shards, { delta: 0 - photo.bytes, photos: -1, backup: 0 - (photo.backupSize || 0) }, [
      { Delete: removeLive(photo) },
      { Put: { TableName: table, Item: tombItem(id, photo, stamp) } },
      ...(photo.restoredFromBackup ? [{ Delete: { TableName: table, Key: deletedKey(id, `${photo.id}.${photo.uploadId}`) } }] : []),
    ]),
    // Rule for owners and admins: hidden and quota released, the audit record takes its place, the backup stays counted.
    // A record still unbacked stays in the BACKUP# index, so its backup can finish and be re-driven.
    hidePhoto({ bucketId: id, shards, photo, actor, stamp, earlier }) {
      const deletedId = `${photo.id}.${photo.uploadId}`, { updatedAt, ...rest } = photo;
      const Item = { ...deletedKey(id, deletedId), ...rest, deletedId, actorUid: actor.uid, actorRole: actor.isAdmin ? 'admin' : 'owner', deletedAt: stamp, ...(earlier?.length ? { earlier } : {}), ...unbackedKeys(id, photo) };
      return withShard(id, shards, { delta: 0 - photo.bytes, photos: -1 }, [{ Delete: removeLive(photo) }, { Put: { TableName: table, Item } }]);
    },
    async deletedCounts(id, cursor) {
      const filter = 'attribute_not_exists(#restoredAt)';
      const page = await send(new QueryCommand({
          TableName: table, KeyConditionExpression: '#pk = :p AND begins_with(#sk, :s)',
          FilterExpression: filter, ProjectionExpression: '#backupState', ExpressionAttributeNames: names('#pk #sk #backupState', filter),
          ExpressionAttributeValues: { ':p': pk(id), ':s': 'DELETED#' },
          ConsistentRead: true, ExclusiveStartKey: cursor, Limit: 500,
        }));
      const items = page.Items || [];
      return { deleted: items.length, restorable: items.filter(item => item.backupState === 'done').length, nextCursor: page.LastEvaluatedKey };
    },
    async listDeleted(id, { limit, cursor }) {
      const page = await query({ keyExpr: '#pk = :p AND begins_with(#sk, :s)', values: { ':p': pk(id), ':s': 'DELETED#' }, limit, cursor, fixed: { pk: pk(id) }, allowed: ['sk'], check: k => k.sk.startsWith('DELETED#'), consistent: true });
      return { items: page.items.map(strip), nextCursor: page.nextCursor };
    },
    async getDeleted(id, deletedId) { const { Item } = await send(new GetCommand({ TableName: table, Key: deletedKey(id, deletedId), ConsistentRead: true })); return strip(Item); },
    // The photo comes back as its quality-80 backup. The record stays as the audit trail, marked restored.
    restorePhoto({ bucketId: id, shards, deleted, actor, stamp }) {
      const { deletedId, deletedAt, actorUid, actorRole, earlier, restoredAt, restoredBy, lateBackupAt, ...photo } = deleted;
      const bytes = photo.backupSize + (photo.thumbSize || 0), u = 'SET #restoredAt = :t, #restoredBy = :by', c = 'attribute_exists(#sk) AND attribute_not_exists(#restoredAt)';
      return withShard(id, shards, { delta: bytes, photos: 1, allow: 'live' }, [
        { Update: { TableName: table, Key: deletedKey(id, deletedId), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':t': stamp, ':by': actor.uid } } },
        { Put: { TableName: table, Item: photoItem(id, { ...photo, size: photo.backupSize, bytes, restoredFromBackup: true, revision: photo.revision + 1, updatedAt: stamp }), ConditionExpression: 'attribute_not_exists(#sk)', ExpressionAttributeNames: { '#sk': 'sk' } } },
      ]);
    },
    // The transaction only records a backup if the photo still points at the file that was backed up.
    // deletedId set means the owner deleted the photo before its backup finished: the record is that audit record.
    recordBackup({ bucketId: id, shards, photoId, deletedId, imageKey, backupKey, backupSize, stamp }) {
      const u = `SET #backupKey = :k, #backupSize = :s, #backupState = :done, #backupAt = :t${deletedId ? ', #lateBackupAt = :t' : ''} REMOVE #gsi2pk, #gsi2sk, #gsi3pk, #gsi3sk, #backupError`, c = '#imageKey = :i AND #backupState <> :done';
      return withShard(id, shards, { backup: backupSize }, [{ Update: { TableName: table, Key: deletedId ? deletedKey(id, deletedId) : photoKey(id, photoId), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':k': backupKey, ':s': backupSize, ':done': 'done', ':t': stamp, ':i': imageKey } } }]);
    },
    async markBackupFailed({ bucketId: id, photo, deletedId, reason }) {
      const u = 'SET #backupState = :f, #backupError = :e, #gsi2sk = :g, #gsi3pk = :gp, #gsi3sk = :gs ADD #backupAttempts :one', c = '#imageKey = :i AND #backupState <> :done';
      await send(new UpdateCommand({ TableName: table, Key: deletedId ? deletedKey(id, deletedId) : photoKey(id, photo.id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':f': 'failed', ':e': String(reason).slice(0, 200), ':g': `failed#${stamp13(photo.createdAt)}#${photo.id}`, ':gp': 'FAILED', ':gs': failedKeys(id, photo).gsi3sk, ':one': 1, ':i': photo.imageKey, ':done': 'done' } })).catch(error => { if (!error.conflict) throw error; });
    },
    async backupCounts(id) {
      const count = async state => {
        let total = 0, ExclusiveStartKey;
        do {
          const page = await send(new QueryCommand({ TableName: table, IndexName: 'GSI2', KeyConditionExpression: '#gsi2pk = :p AND begins_with(#gsi2sk, :s)', ExpressionAttributeNames: names('#gsi2pk #gsi2sk'), ExpressionAttributeValues: { ':p': `BACKUP#${id}`, ':s': `${state}#` }, Select: 'COUNT', ExclusiveStartKey }));
          total += page.Count; ExclusiveStartKey = page.LastEvaluatedKey;
        } while (ExclusiveStartKey);
        return total;
      };
      const [pending, failed] = await Promise.all([count('pending'), count('failed')]);
      return { pending, failed, unbacked: pending + failed };
    },
    // Platform-wide, for the admin overview. Failed backups are few, so reading them all is cheap. No expired row is possible: purges delete them.
    async failedBackupCounts() {
      const byBucket = new Map(); let ExclusiveStartKey;
      do {
        const page = await send(new QueryCommand({ TableName: table, IndexName: 'GSI3', KeyConditionExpression: '#gsi3pk = :p', ExpressionAttributeNames: names('#gsi3pk'), ExpressionAttributeValues: { ':p': 'FAILED' }, ExclusiveStartKey }));
        for (const item of page.Items) { const id = item.pk.slice(7); byBucket.set(id, (byBucket.get(id) || 0) + 1); }
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return { failed: [...byBucket.values()].reduce((a, b) => a + b, 0), buckets: [...byBucket].map(([bucketId, failed]) => ({ bucketId, failed })) };
    },
    async listUnbacked(id, { limit, cursor }) {
      const fixed = { gsi2pk: `BACKUP#${id}`, pk: pk(id) };
      const page = await query({ index: 'GSI2', keyExpr: '#gsi2pk = :p', values: { ':p': fixed.gsi2pk }, limit, cursor, fixed, allowed: ['gsi2sk', 'sk'], check: k => /^(PHOTO|DELETED)#/.test(k.sk) });
      return { items: page.items.map(i => ({ imageKey: i.imageKey })), nextCursor: page.nextCursor };
    },
    // Album lock: the `lock` map on META holds the hash, version, the owners who may use the code and the events for a
    // notice. Only its own fields are written, by path, so settings and a reset request written in between are never lost.
    // Set is conditional on ownersRev, which every owner add or remove bumps, not having moved since the owners were read,
    // so the owners snapshot is exact even when both happen in the same millisecond.
    setLock(id, lock, ownersRev) {
      const u = 'SET #lock = :lock', c = `attribute_exists(#pk) AND attribute_not_exists(#lock) AND #status <> :deleting AND ${ownersRev === undefined ? 'attribute_not_exists(#ownersRev)' : '#ownersRev = :r'}`;
      return send(new UpdateCommand({ TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':lock': lock, ':deleting': 'deleting', ...(ownersRev === undefined ? {} : { ':r': ownersRev }) } }));
    },
    getLockState,
    // Tries are counted three ways, all spent BEFORE the code is checked, in one transaction with a check that the caller
    // still holds this version of the code, each part conditional on what was just read:
    //   BUCKET#<id> / LOCKTRY#<uid>    this account on this bucket: maxTries, then a doubling lockout. Purged with the bucket.
    //   UID#<uid> / LOCKBUDGET         this account on all buckets: `daily` tries in any 24 hours. TTL'd.
    //   BUCKET#<id> / LOCKCEILING      all accounts but the one that set the code: `shared` tries in any 24 hours. A right
    //                                  code takes back only its own entry, so success never resets it.
    // A refusal that only exists because of tries started in the last few seconds (they may still turn out right and be
    // given back) answers busy, not locked out: parallel right codes from one owner are never told to wait a day.
    async spendLockTry(id, uid, { now, maxTries, lockoutFor, daily, shared, dayMs, freshMs }) {
      for (let attempt = 0; attempt < attempts * 3; attempt++) {
        const meta = await getItem(metaKey(id)), lock = meta?.lock;
        if (!lock) throw conflict(null, [], 'unlocked');
        if (lockHolders(lock)[uid] === undefined) throw conflict(null, [], 'notEligible');
        const capped = uid !== lock.setBy, { tries, budget, ceiling } = await getLockState(id, uid, { ceiling: capped });
        const refuse = (until, since) => { throw now - since < freshMs ? busy(new Error('tries in flight')) : Object.assign(conflict(null, [], 'lockedOut'), { lockedUntil: until }); };
        const t = { failed: tries?.failed || 0, lockouts: tries?.lockouts || 0, lockedUntil: tries?.lockedUntil || 0 };
        if (t.lockedUntil > now) refuse(t.lockedUntil, tries.lockedAt || 0);
        const window = (item, max) => { const live = liveEntries(item, now, dayMs); if (live.length >= max) refuse(entryAt(live[0]) + dayMs, entryAt(live.at(-1))); return live; };
        const own = window(budget, daily), all = capped ? window(ceiling, shared) : null;
        const last = t.failed + 1 >= maxTries, lockedUntil = last ? now + lockoutFor(t.lockouts) : 0, entry = `${stamp13(now)}#${Math.floor(random() * 1e12).toString(36)}${attempt}`;
        const cas = (item, Item) => ({ Put: { TableName: table, Item: { ...Item, rev: (item?.rev || 0) + 1 }, ConditionExpression: item ? '#rev = :rev' : 'attribute_not_exists(#sk)', ExpressionAttributeNames: item ? { '#rev': 'rev' } : { '#sk': 'sk' }, ...(item ? { ExpressionAttributeValues: { ':rev': item.rev } } : {}) } });
        // Reserve the last try now. Only a wrong code confirms the lockout.
        const metaPart = { ConditionCheck: { TableName: table, Key: metaKey(id), ...holderCondition(lock, uid) } };
        const ttl = Math.ceil((now + dayMs) / 1000) + 3600;
        try {
          await once(new TransactWriteCommand({ TransactItems: [
            metaPart,
            cas(tries, { ...lockTryKey(id, uid), uid, failed: last ? 0 : t.failed + 1, lockouts: last ? t.lockouts + 1 : t.lockouts, lockedUntil, ...(last ? { lockedAt: now } : {}) }),
            cas(budget, { ...budgetKey(uid), spent: [...own, entry], ttl }),
            ...(capped ? [cas(ceiling, { ...ceilingKey(id), spent: [...all, entry], ttl })] : []),
          ] }));
          return { lock: strip(lock), entry, capped, lockedUntil, lockedAt: now, triesLeft: Math.min(last ? 0 : maxTries - t.failed - 1, daily - own.length - 1, capped ? shared - all.length - 1 : Infinity) };
        } catch (error) {
          if (error.busy) { await backoff(attempt); continue; }
          if (!error.conflict) throw error; // another try, an owner change or a code change got there first: read again
        }
      }
      throw busy(new Error('lock try retries exhausted'));
    },
    // A wrong try confirms the bucket's lockout even if a co-owner changed the code.
    async recordLockout(id, uid, { lock, lockedAt, lockedUntil }) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const ev = lockEvent(lock, { type: 'lockout', uid, at: lockedAt });
        const u = 'SET #lock.#events = :ev, #lock.#eventSeq = :seq1';
        try {
          await once(new TransactWriteCommand({ TransactItems: [
            { ConditionCheck: { TableName: table, Key: lockTryKey(id, uid), ConditionExpression: '#lockedAt = :at AND #lockedUntil = :until',
              ExpressionAttributeNames: names('#lockedAt #lockedUntil'), ExpressionAttributeValues: { ':at': lockedAt, ':until': lockedUntil } } },
            { Update: { TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: ev.cond,
              ExpressionAttributeNames: names(u, ev.cond), ExpressionAttributeValues: ev.values } },
          ] }));
          return ev.values[':ev'];
        } catch (error) {
          if (error.busy) { await backoff(attempt); continue; }
          if (!error.conflict) throw error;
          const [meta, tries] = await Promise.all([getItem(metaKey(id)), getItem(lockTryKey(id, uid))]);
          if (!meta?.lock || tries?.lockedAt !== lockedAt || tries.lockedUntil !== lockedUntil) return null;
          lock = meta.lock;
        }
      }
      throw busy(new Error('lockout event retries exhausted'));
    },
    // After a right code: the caller's own counter starts over, and this one try goes back into their daily budget and
    // the bucket's ceiling. Only that entry: nothing anyone else spent, and nothing the caller spent before.
    async clearLockTry(id, uid, { entry, capped }) {
      await send(new DeleteCommand({ TableName: table, Key: lockTryKey(id, uid) }));
      await Promise.all([budgetKey(uid), ...(capped ? [ceilingKey(id)] : [])].map(async Key => {
        for (let attempt = 0; attempt < attempts; attempt++) {
          const item = await getItem(Key);
          if (!item?.spent?.includes(entry)) return;
          const u = 'SET #spent = :s, #rev = :next', c = '#rev = :rev';
          try { await send(new UpdateCommand({ TableName: table, Key, UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':s': item.spent.filter(e => e !== entry), ':next': item.rev + 1, ':rev': item.rev } })); return; }
          catch (error) { if (!error.conflict) throw error; }
        }
        // Given up: the entry stays counted as a wrong code, which errs on the safe side. No account, entry or code here.
        console.warn(JSON.stringify({ albumLockRefundGaveUp: true, bucketId: id, counter: Key.pk.startsWith('UID#') ? 'budget' : 'ceiling', attempts }));
      }));
    },
    // A new hash and the next version, which kills every unlock token. Who set it, who may use it and the reset email stay.
    changeLock(id, lock, uid, hash) {
      const condition = holderCondition(lock, uid);
      return send(new UpdateCommand({ TableName: table, Key: metaKey(id), ...condition,
        UpdateExpression: 'SET #lock.#hash = :h, #lock.#version = :nv',
        ExpressionAttributeNames: { ...condition.ExpressionAttributeNames, '#hash': 'hash' },
        ExpressionAttributeValues: { ...condition.ExpressionAttributeValues, ':h': hash, ':nv': lock.version + 1 } }));
    },
    // Resume restore-all after this deleted record: the same position listDeleted's own cursor would carry.
    deletedCursor: deletedId => Buffer.from(JSON.stringify({ sk: `DELETED#${deletedId}` })).toString('base64url'),
    removeLock(id, lock, uid) {
      return send(new UpdateCommand({ TableName: table, Key: metaKey(id), UpdateExpression: 'REMOVE #lock', ...holderCondition(lock, uid) }));
    },
    // ---- Album code reset (W2) ----
    // A reset link: the whole lock.reset map is written at once (it is only ever ours). Conditional on the code's version
    // and on the reset record that was read (rev), so parallel requests can never pass the hourly send limit.
    requestLockReset(id, { version, prevRev, reset }) {
      const u = 'SET #lock.#reset = :r', c = `#lock.#version = :v AND #status <> :deleting AND ${prevRev === undefined ? 'attribute_not_exists(#lock.#reset)' : '#lock.#reset.#rev = :pr'}`;
      return send(new UpdateCommand({ TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':r': reset, ':v': version, ':deleting': 'deleting', ...(prevRev === undefined ? {} : { ':pr': prevRev }) } }));
    },
    // The mail did not go out: our link is made unusable, and the link it replaced (still valid when replaced, same code
    // version) is put back. Only while ours is still the stored link, so a newer mailed link is never touched. The sends
    // stay counted.
    async dropLockResetToken(id, tokenHash, previous) {
      const u = previous ? 'SET #lock.#reset.#tokenHash = :old, #lock.#reset.#expiresAt = :oe' : 'REMOVE #lock.#reset.#tokenHash, #lock.#reset.#expiresAt', c = '#lock.#reset.#tokenHash = :th';
      try { await send(new UpdateCommand({ TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':th': tokenHash, ...(previous ? { ':old': previous.tokenHash, ':oe': previous.expiresAt } : {}) } })); }
      catch (error) { if (!error.conflict) throw error; } // already replaced or used: nothing of ours is left
    },
    // One write: the new hash and version, lock.owners rebuilt from the bucket's current owners, the setter fields, the link
    // used up, an event, the notice for the other owners, and every try counter of this bucket for the new holders gone
    // (each rebuilt owner's LOCKTRY and the bucket ceiling: old guesses say nothing about the new code; at most 22 items
    // with 20 owners). Daily budgets (UID#...) span buckets and stay. Conditional on the version and
    // the link that were checked, on ownersRev (so the rebuilt list is exact) and on the event sequence, so one link lands
    // once however many resets race for it.
    resetLock(id, { lock, tokenHash, ownersRev, next, event, notice, uid }) {
      const ev = lockEvent(lock, event);
      const u = 'SET #lock.#hash = :h, #lock.#version = :nv, #lock.#lockOwners = :o, #lock.#setBy = :u, #lock.#setAt = :t, #lock.#email = :e, #lock.#events = :ev, #lock.#eventSeq = :seq1, #resetNotice = :n REMOVE #lock.#reset.#tokenHash, #lock.#reset.#expiresAt';
      const c = `#lock.#version = :v AND #lock.#reset.#tokenHash = :th AND #status <> :deleting AND ${ownersRev === undefined ? 'attribute_not_exists(#ownersRev)' : '#ownersRev = :r'} AND ${ev.cond}`;
      return send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: { ...names(u, c), '#lockOwners': 'owners' }, ExpressionAttributeValues: { ':h': next.hash, ':nv': next.version, ':o': next.owners, ':u': next.setBy, ':t': next.setAt, ':e': next.email, ':n': notice, ':v': lock.version, ':th': tokenHash, ':deleting': 'deleting', ...(ownersRev === undefined ? {} : { ':r': ownersRev }), ...ev.values } } },
        ...[...new Set([uid, ...Object.keys(next.owners)])].map(owner => ({ Delete: { TableName: table, Key: lockTryKey(id, owner) } })),
        { Delete: { TableName: table, Key: ceilingKey(id) } },
      ] }));
    },
    // Marks the notice seen by one account, only if it is still the notice the account saw. Answers false otherwise.
    async ackResetNotice(id, uid, at, stamp) {
      const u = 'SET #resetNotice.#seen.#u = :t', c = '#resetNotice.#at = :at';
      try { await send(new UpdateCommand({ TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: { ...names(u, c), '#u': uid }, ExpressionAttributeValues: { ':t': stamp, ':at': at } })); return true; }
      catch (error) { if (error.conflict) return false; throw error; }
    },
    // One alert email of a kind per bucket per window: whoever claims the slot sends. Answers false when throttled.
    async claimLockAlert(id, kind, now, windowMs) {
      const c = 'attribute_not_exists(#sk) OR #at <= :cut';
      try { await send(new PutCommand({ TableName: table, Item: { ...alertKey(id, kind), at: now }, ConditionExpression: c, ExpressionAttributeNames: names(c), ExpressionAttributeValues: { ':cut': now - windowMs } })); return true; }
      catch (error) { if (error.conflict) return false; throw error; }
    },
    // Break glass, from the support script only: the code goes, the owners get a notice, an audit record is written, in
    // one transaction conditional on the version support looked at.
    supportResetLock(id, { version, stamp }) {
      const u = 'SET #resetNotice = :n REMOVE #lock', c = '#lock.#version = :v AND #status <> :deleting';
      return send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: table, Key: metaKey(id), UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':n': { at: stamp, by: 'support', seen: {} }, ':v': version, ':deleting': 'deleting' } } },
        { Put: { TableName: table, Item: { pk: pk(id), sk: `LOCKAUDIT#${stamp13(stamp)}#${Math.floor(random() * 1e12).toString(36)}`, type: 'support-reset', at: stamp, lockVersion: version }, ConditionExpression: 'attribute_not_exists(#sk)', ExpressionAttributeNames: { '#sk': 'sk' } } },
      ] }));
    },
    // Every account's tries on this bucket and the bucket's ceiling. Daily budgets (UID#...) span buckets and stay.
    async clearLockCounters(id) {
      const keys = []; let ExclusiveStartKey;
      do {
        const page = await send(new QueryCommand({ TableName: table, KeyConditionExpression: '#pk = :p AND begins_with(#sk, :t)', ExpressionAttributeNames: names('#pk #sk'), ExpressionAttributeValues: { ':p': pk(id), ':t': 'LOCKTRY#' }, ConsistentRead: true, ExclusiveStartKey }));
        keys.push(...page.Items.map(({ pk: p, sk }) => ({ pk: p, sk }))); ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      await this.deleteItems([...keys, ceilingKey(id)]);
      return keys.length;
    },
    // Fixed-window counter. Over the limit raises a conflict; the handler turns that into 429.
    rateHit({ bucketId: id, key, max, windowMs, now }) {
      const windowStart = Math.floor(now / windowMs) * windowMs, c = 'attribute_not_exists(#n) OR #n < :max', u = 'ADD #n :one SET #ttl = :ttl';
      return send(new UpdateCommand({ TableName: table, Key: { pk: pk(id), sk: `RATE#${key}#${windowStart}` }, UpdateExpression: u, ConditionExpression: c, ExpressionAttributeNames: names(u, c), ExpressionAttributeValues: { ':one': 1, ':max': max, ':ttl': Math.floor((windowStart + windowMs) / 1000) + 3600 } }));
    },
    // Guest display names, one item per contributor in the bucket's partition, so a bucket purge removes them too.
    async getContributorName(id, contributorId) { const { Item } = await send(new GetCommand({ TableName: table, Key: { pk: pk(id), sk: `CONTRIB#${contributorId}` }, ConsistentRead: true })); return Item?.name; },
    setContributorName: (id, contributorId, name, stamp) => send(new PutCommand({ TableName: table, Item: { pk: pk(id), sk: `CONTRIB#${contributorId}`, name, updatedAt: stamp } })),
    // Event songs: one record per Firestore event id, outside any bucket.
    async getSong(eventId) { const { Item } = await send(new GetCommand({ TableName: table, Key: { pk: `EVENT#${eventId}`, sk: 'SONG' }, ConsistentRead: true })); return strip(Item); },
    putSong(song, baseRevision) {
      // Older records have no revision, so compare their immutable object key instead.
      const condition = baseRevision === null
        ? 'attribute_not_exists(#pk)'
        : '#revision = :base OR (attribute_not_exists(#revision) AND #key = :base)';
      // Publish the new pointer and mark the attempt together. A sweep that
      // already claimed the attempt prevents a late write from publishing it.
      const Put = {
        TableName: table, Item: { pk: `EVENT#${song.eventId}`, sk: 'SONG', ...song },
        ConditionExpression: condition, ExpressionAttributeNames: names(condition),
        ...(baseRevision === null ? {} : { ExpressionAttributeValues: { ':base': baseRevision } }),
      };
      const Update = {
        TableName: table, Key: songAttemptKey(song.eventId, song.revision),
        UpdateExpression: 'SET #published = :yes',
        ConditionExpression: 'attribute_exists(#pk) AND attribute_not_exists(#purging)',
        ExpressionAttributeNames: names('#published #pk #purging'),
        ExpressionAttributeValues: { ':yes': true },
      };
      return send(new TransactWriteCommand({ ClientRequestToken: song.revision, TransactItems: [{ Put }, { Update }] }));
    },
    putSongAttempt({ eventId, revision, uploadId, key, previousKey }, stamp) {
      const dueAt = stamp + SONG_CLEANUP_GRACE_MS;
      return send(new PutCommand({ TableName: table, Item: {
        ...songAttemptKey(eventId, revision), eventId, revision, uploadId, key, previousKey,
        dueAt, gsi2pk: 'SONGCLEANUP', gsi2sk: `${stamp13(dueAt)}#${revision}`,
      } }));
    },
    deleteSongAttempt: ({ eventId, revision }) => send(new DeleteCommand({ TableName: table, Key: songAttemptKey(eventId, revision) })),
    async getSongUpload(eventId, id) {
      const { Item } = await send(new GetCommand({ TableName: table, Key: { pk: `EVENT#${eventId}`, sk: `UPLOAD#${id}` }, ConsistentRead: true }));
      return strip(Item);
    },
    putSongUpload: (eventId, id, baseRevision, expiresAt) => send(new PutCommand({
      TableName: table, Item: { pk: `EVENT#${eventId}`, sk: `UPLOAD#${id}`, baseRevision, expiresAt, ttl: Math.ceil(expiresAt / 1000) },
    })),
    // --- Used by the sweeps only ---
    async listDueSongAttempts({ now, limit = 100, cursor }) {
      const fixed = { gsi2pk: 'SONGCLEANUP' };
      const page = await query({ index: 'GSI2', keyExpr: '#gsi2pk = :p AND #gsi2sk <= :t', values: { ':p': 'SONGCLEANUP', ':t': `${stamp13(now)}~` }, limit, cursor, fixed, allowed: ['gsi2sk', 'pk', 'sk'] });
      return { keys: page.items.map(({ pk, sk }) => ({ pk, sk })), nextCursor: page.nextCursor };
    },
    async claimSongAttempt(Key, now) {
      const condition = 'attribute_exists(#pk) AND #dueAt <= :now';
      try {
        const { Attributes } = await send(new UpdateCommand({
          TableName: table, Key, ConditionExpression: condition, UpdateExpression: 'SET #purging = :yes',
          ExpressionAttributeNames: names(condition, '#purging'), ExpressionAttributeValues: { ':now': now, ':yes': true },
          ReturnValues: 'ALL_NEW',
        }));
        return strip(Attributes);
      } catch (error) {
        if (!error.conflict) throw error;
        return null; // the API or another sweep already completed this attempt
      }
    },
    async markDeleting(id, meta, { stamp, by, queue }) {
      const fields = { status: 'deleting', deleteRequestedAt: meta.deleteRequestedAt || stamp, updatedAt: stamp, ...(by ? { deleteRequestedBy: by } : {}), ...(queue ? { gsi2pk: 'PURGE', gsi2sk: `${stamp13(stamp)}#${id}` } : {}) };
      const { Attributes } = await send(new UpdateCommand(setFields(metaKey(id), fields)));
      await setShardStates(id, Attributes.shards, 'closed');
      return strip(Attributes);
    },
    async listExpiredDemos({ now, limit = 100, cursor }) {
      const fixed = { gsi2pk: 'DEMO' };
      const page = await query({ index: 'GSI2', keyExpr: '#gsi2pk = :p AND #gsi2sk <= :t', values: { ':p': 'DEMO', ':t': `${stamp13(now)}~` }, limit, cursor, fixed, allowed: ['gsi2sk', 'pk', 'sk'] });
      return { ids: page.items.map(i => i.pk.slice(7)), nextCursor: page.nextCursor };
    },
    async listPurgeQueue({ limit = 100, cursor }) {
      const fixed = { gsi2pk: 'PURGE' };
      const page = await query({ index: 'GSI2', keyExpr: '#gsi2pk = :p', values: { ':p': 'PURGE' }, limit, cursor, fixed, allowed: ['gsi2sk', 'pk', 'sk'] });
      return { ids: page.items.map(i => i.pk.slice(7)), nextCursor: page.nextCursor };
    },
    // Also used for copies left by a refused commit: the sweep removes them unless some photo or record owns the upload by then.
    addTombstone: (id, photo, stamp) => send(new PutCommand({ TableName: table, Item: tombItem(id, photo, stamp) })),
    async getTombstone(id, tombId) { const { Item } = await send(new GetCommand({ TableName: table, Key: { pk: pk(id), sk: `TOMB#${tombId}` }, ConsistentRead: true })); return Item; },
    async listDueTombstones({ now, limit = 100, cursor }) {
      const fixed = { gsi2pk: 'PHOTOPURGE' };
      const page = await query({ index: 'GSI2', keyExpr: '#gsi2pk = :p AND #gsi2sk <= :t', values: { ':p': 'PHOTOPURGE', ':t': `${stamp13(now)}~` }, limit, cursor, fixed, allowed: ['gsi2sk', 'pk', 'sk'] });
      return { items: page.items.map(i => { const [photoId, uploadId] = i.sk.slice(5).split('.'); return { tombstoneId: `${i.pk.slice(7)}/${photoId}.${uploadId}`, bucketId: i.pk.slice(7), key: { pk: i.pk, sk: i.sk } }; }), nextCursor: page.nextCursor };
    },
    async listBucketItems(id, cursor) {
      const page = await query({ keyExpr: '#pk = :p', values: { ':p': pk(id) }, limit: 1000, cursor, fixed: { pk: pk(id) }, allowed: ['sk'], consistent: true, project: '#pk, #sk' });
      return { keys: page.items.filter(i => i.sk !== 'META').map(({ pk: p, sk }) => ({ pk: p, sk })), nextCursor: page.nextCursor };
    },
    async deleteItems(keys) {
      for (let i = 0; i < keys.length; i += 25) {
        let RequestItems = { [table]: keys.slice(i, i + 25).map(Key => ({ DeleteRequest: { Key } })) };
        for (let attempt = 0, left = RequestItems[table].length; RequestItems?.[table]?.length; attempt++) {
          ({ UnprocessedItems: RequestItems } = await send(new BatchWriteCommand({ RequestItems })));
          const now = RequestItems?.[table]?.length || 0;
          if (now < left) { attempt = -1; left = now; continue; } // progress, so the retry budget starts over
          if (now) { if (attempt >= attempts) throw busy(new Error('batch write')); await backoff(attempt); }
        }
      }
    },
    deleteMeta: id => send(new DeleteCommand({ TableName: table, Key: metaKey(id) })),
  };
}
