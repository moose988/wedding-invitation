import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify, createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { sanitizeDocument, COPY } from '../src/firestore-backup/schema.mjs';
import { countGroup, accessToken, BudgetError, createBudget, decodeValue, readGroup } from '../src/firestore-backup/reader.mjs';
import { runBackup } from '../src/firestore-backup/run.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccount = {
  client_email: 'backup@example.invalid',
  private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
};
const now = () => Date.UTC(2026, 11, 14);
const oauth = 'https://oauth2.googleapis.com/token';
const projectId = 'demo-backup';
const root = 'https://firestore.googleapis.com/v1/';
const prefix = 'projects/demo-backup/databases/(default)/documents';
const ok = data => ({ ok: true, json: async () => data });
const doc = (path, fields = {}) => ({ document: { name: prefix + '/' + path, fields } });
const str = stringValue => ({ stringValue });

test('signed datastore assertion and safe OAuth errors', async () => {
  let request;
  const fetch = async (...args) => {
    request = args;
    return ok({ access_token: 'fake' });
  };
  assert.equal(await accessToken({ fetch, serviceAccount, now }), 'fake');
  const [url, options] = request;
  assert.equal(url, oauth);
  assert.equal(options.method, 'POST');
  const form = new URLSearchParams(options.body);
  assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, payload, signature] = form.get('assertion').split('.');
  const decode = part => JSON.parse(Buffer.from(part, 'base64url'));
  assert.equal(decode(header).alg, 'RS256');
  assert.ok(verify('RSA-SHA256', Buffer.from(header + '.' + payload), publicKey, Buffer.from(signature, 'base64url')));
  assert.deepEqual(decode(payload), {
    iss: serviceAccount.client_email, sub: serviceAccount.client_email, aud: oauth,
    scope: 'https://www.googleapis.com/auth/datastore', iat: now() / 1000, exp: now() / 1000 + 3600,
  });
  await assert.rejects(accessToken({ serviceAccount, now, fetch: async () => ({
    ok: false, status: 403, statusText: serviceAccount.private_key,
  }) }), error => /403/.test(error.message) && !error.message.includes('PRIVATE KEY'));
  await assert.rejects(accessToken({ serviceAccount, now, fetch: async () => {
    throw Error(serviceAccount.private_key);
  } }), error => !error.message.includes('PRIVATE KEY'));
});

test('REST values decode recursively and unsupported values are discarded', () => {
  const values = [str('a'), { booleanValue: false }, { integerValue: '2' },
    { integerValue: '9007199254740993' }, { doubleValue: 1.5 }, { nullValue: null }];
  assert.deepEqual(decodeValue({ mapValue: { fields: { a: { arrayValue: { values } } } } }),
    { a: ['a', false, 2, '9007199254740993', 1.5, null] });
  assert.equal(decodeValue({ timestampValue: new Date(now()).toISOString() }).toMillis(), now());
  const data = {
    name: decodeValue({ referenceValue: 'private' }),
    phone: decodeValue({ geoPointValue: { latitude: 1, longitude: 2 } }),
    notes: decodeValue({ bytesValue: 'YQ==' }),
  };
  assert.ok(data.notes instanceof Uint8Array);
  assert.deepEqual(sanitizeDocument('clients', 'c', data).dropped, ['name', 'phone', 'notes']);
});

test('group cursor, empty page cost, exact cap and project validation', async () => {
  const pages = [[doc('clients/a'), doc('clients/b')], [{ readTime: 'end' }]];
  const queries = [];
  const fetch = async (url, options) => {
    assert.equal(url, root + prefix + ':runQuery');
    assert.equal(options.method, 'POST');
    queries.push(JSON.parse(options.body).structuredQuery);
    return ok(pages.shift());
  };
  const budget = createBudget(3);
  const options = { fetch, projectId, token: 'fake', collectionId: 'clients', budget, pageSize: 2 };
  const rows = [];
  for await (const row of readGroup(options)) rows.push(row);
  assert.deepEqual(rows[1], { path: 'clients/b', id: 'b', data: {} });
  const query = { from: [{ collectionId: 'clients', allDescendants: true }],
    orderBy: [{ field: { fieldPath: '__name__' } }], limit: 2 };
  assert.deepEqual(queries, [query, { ...query, limit: 1, startAt: {
    values: [{ referenceValue: prefix + '/clients/b' }], before: false,
  } }]);
  assert.equal(budget.used, 3);
  assert.throws(() => budget.use(1), BudgetError);
  assert.equal(budget.used, 3);
  await assert.rejects(readGroup({ ...options, projectId: '../bad' }).next());
  assert.equal(queries.length, 2);
});

const groupIds = [...new Set(Object.keys(COPY).map(pattern => pattern.split('/').at(-1)))];
const aggregate = n => ok([{ result: { aggregateFields: { total: { integerValue: String(n) } } } }]);

test('countGroup counts descendants with a REST aggregation', async () => {
  let request;
  const fetch = async (...args) => { request = args; return aggregate(1001); };
  const options = { fetch, token: 'fake', projectId, collectionId: 'clients' };
  assert.equal(await countGroup(options), 1001);
  const [url, init] = request;
  assert.equal(url, root + prefix + ':runAggregationQuery');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer fake');
  assert.deepEqual(JSON.parse(init.body), { structuredAggregationQuery: {
    structuredQuery: { from: [{ collectionId: 'clients', allDescendants: true }] },
    aggregations: [{ alias: 'total', count: {} }],
  } });
  await assert.rejects(countGroup({ ...options, fetch: async () => ok([]) }));
});

function fixture(overrides = {}) {
  const counted = [];
  const groups = {
    weddings: [doc('weddings/A'), doc('weddings/B')],
    guests: [doc('weddings/A/guests/g', {
      fullName: str('Alice'), token: str('private1'), inviteLink: str('private2'),
    }), doc('other/x/guests/g', { fullName: str('private3') })],
    quotes: [doc('clients/c/quotes/q', { number: str('123') })],
  };
  const queried = [];
  const limits = [];
  const puts = [];
  const fetch = async (url, options) => {
    if (url === oauth) return ok({ access_token: 'fake' });
    if (url.endsWith(':runAggregationQuery')) {
      const id = JSON.parse(options.body).structuredAggregationQuery.structuredQuery.from[0].collectionId;
      counted.push(id);
      return aggregate(overrides[id] ?? groups[id]?.length ?? 0);
    }
    const { from: [{ collectionId }], limit } = JSON.parse(options.body).structuredQuery;
    queried.push(collectionId);
    limits.push(limit);
    const extra = overrides.extraReadDocuments?.[collectionId] ?? [];
    return ok([...(groups[collectionId] ?? []), ...extra].slice(0, limit));
  };
  const storage = { async put(key, body, sha256) { puts.push({ key, body, sha256 }); } };
  return { counted, queried, limits, puts, options: { fetch, serviceAccount, projectId, storage, now, readCap: 100 } };
}

test('preflight charges empty groups and rounds up each thousand before any reads or puts', async () => {
  const estimate = 1006 + groupIds.length;
  const cost = groupIds.length + 1;
  for (const cap of [3, estimate + cost - 1, estimate + cost]) {
    const { options, counted, queried, puts } = fixture({ clients: 1001 });
    const result = await runBackup({ ...options, readCap: cap });
    assert.deepEqual(counted, groupIds);
    if (cap < estimate + cost) {
      assert.deepEqual(result, { ok: false, reason: 'OVER_BUDGET', estimate, cap });
      assert.deepEqual(queried, []);
      assert.deepEqual(puts, []);
    } else {
      assert.equal(result.reads, cost + groupIds.length + 2);
    }
  }
});

test('budget exhaustion after preflight prevents publication', async () => {
  // Preflight charges one read per group and estimates one per group plus two guests and one quote.
  const remaining = groupIds.length + 3;
  const { options, counted, queried, limits, puts } = fixture({
    weddings: 0,
    extraReadDocuments: {
      weddings: Array.from({ length: remaining - 1 }, (_, i) => doc('weddings/extra-' + i)),
    },
  });
  await assert.rejects(runBackup({ ...options, readCap: groupIds.length + remaining }), error =>
    error instanceof BudgetError && error.message === 'Read budget failed');
  assert.deepEqual(counted, groupIds);
  assert.deepEqual(queried, ['weddings']);
  assert.deepEqual(limits, [remaining]);
  assert.deepEqual(puts, []);
});

test('dry run counts each group once including empty queries', async () => {
  const { options, puts, queried } = fixture();
  const result = await runBackup({ ...options, dryRun: true });
  const groups = new Set(Object.keys(COPY).map(pattern => pattern.split('/').at(-1)));
  assert.deepEqual(new Set(queried), groups);
  assert.equal(queried.length, groups.size);
  assert.equal(result.reads, 2 * groups.size + 2);
  assert.equal(result.events, 2);
  assert.equal(result.counts['weddings/*/guests'], 1);
  assert.deepEqual(result.dropped['weddings/*/guests'], { token: 1, inviteLink: 1 });
  assert.equal(puts.length, 0);
});

test('only sanitized records reach isolated files and manifest is last', async () => {
  const { options, puts, queried } = fixture();
  const result = await runBackup(options);
  assert.equal(result.files, 3);
  assert.ok(!queried.includes('invitationTokens') && !queried.includes('publicGuests'));
  for (const { body, sha256 } of puts) {
    assert.equal(createHash('sha256').update(body).digest('hex'), sha256);
  }
  const manifest = puts.pop();
  assert.equal(manifest.key, 'v1/runs/2026-12-14/' + result.runId + '/manifest.json');
  assert.equal(puts.length, 3);
  const files = puts.map(({ key, body, sha256 }) => {
    const content = gunzipSync(body).toString();
    assert.doesNotMatch(content, /private|inviteLink|token/);
    const rows = content.trim().split('\n').map(line => JSON.parse(line));
    if (key.includes('/events/A/')) assert.match(content, /Alice/);
    if (key.includes('/events/B/')) assert.doesNotMatch(content, /Alice|weddings\/A/);
    return { key, sha256, count: rows.length };
  }).sort((a, b) => a.key.localeCompare(b.key));
  assert.ok(files[0].key.endsWith('/quotes.json.gz'));
  assert.match(files[1].key, /\/events\/A\//);
  assert.match(files[2].key, /\/events\/B\//);
  const metadata = JSON.parse(manifest.body);
  assert.deepEqual(metadata.files, files);
  assert.deepEqual(metadata.groupCounts, {
    ...Object.fromEntries(groupIds.map(id => [id, 0])), weddings: 2, guests: 2, quotes: 1,
  });
  assert.equal(metadata.estimate, groupIds.length + 5);
});

test('failed file write stops publication and hides data', async () => {
  const { options, puts } = fixture();
  options.storage.put = async key => {
    puts.push(key);
    if (puts.length === 2) throw Error('private');
  };
  await assert.rejects(runBackup(options), error => !error.message.includes('private'));
  assert.equal(puts.length, 2);
  assert.ok(puts.every(key => key.endsWith('.gz')));
});

test('query failures discard transport and JSON errors and preserve HTTP status only', async () => {
  const original = new Error('private');
  const fail = () => { throw original; };
  for (const [fetch, message] of [
    [fail, 'Query failed'],
    [async () => ({ ok: true, json: fail }), 'Query failed'],
    [async () => ({ ok: false, status: 403, statusText: 'private' }), 'HTTP 403'],
  ]) {
    await assert.rejects(readGroup({ fetch, projectId, collectionId: 'clients', budget: createBudget(1) }).next(),
      error => error !== original && error.message === message && !('cause' in error));
  }
});

test('page limits bound reads before fetching and require room for an empty final page', async () => {
  for (const cap of [5, 12, 13]) {
    const budget = createBudget(cap);
    const docs = Array.from({ length: 12 }, (_, i) => doc('clients/' + i));
    const limits = [];
    const fetch = async (_, options) => {
      const { limit } = JSON.parse(options.body).structuredQuery;
      limits.push(limit);
      return ok(docs.splice(0, limit));
    };
    const read = async () => {
      for await (const row of readGroup({ fetch, projectId, collectionId: 'clients', budget, pageSize: 4 })) {
        assert.ok(row.id);
      }
    };
    if (cap === 13) await read();
    else await assert.rejects(read(), BudgetError);
    assert.deepEqual(limits, cap === 5 ? [4, 1] : cap === 12 ? [4, 4, 4] : [4, 4, 4, 1]);
    assert.equal(budget.used, cap);
  }
});

test('nonfinite doubles survive backup encoding as exact scalar markers', async () => {
  const { options, puts } = fixture();
  const fetch = options.fetch;
  options.fetch = async (url, request) => {
    if (url.endsWith(':runQuery') && JSON.parse(request.body).structuredQuery.from[0].collectionId === 'quotes') {
      return ok([doc('clients/c/quotes/q', {
        number: { doubleValue: 'NaN' }, terms: { doubleValue: 'Infinity' }, notes: { doubleValue: '-Infinity' },
      })]);
    }
    return fetch(url, request);
  };
  await runBackup(options);
  const quote = JSON.parse(gunzipSync(puts.find(file => file.key.endsWith('/quotes.json.gz')).body).toString());
  assert.deepEqual(quote.data, {
    number: { $double: 'NaN' }, terms: { $double: 'Infinity' }, notes: { $double: '-Infinity' },
  });
  assert.deepEqual(sanitizeDocument('clients', 'c', {
    name: { $double: 'NaN', extra: true }, phone: { $double: '1' },
  }).dropped, ['name', 'phone']);
});
