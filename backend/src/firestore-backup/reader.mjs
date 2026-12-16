import { SignJWT, importPKCS8 } from 'jose';

export class BudgetError extends Error {}

export function createBudget(cap) {
  if (!Number.isSafeInteger(cap) || cap < 0) throw new BudgetError('Invalid read cap');
  let used = 0;
  return {
    cap,
    get used() { return used; },
    use(n) {
      if (!Number.isSafeInteger(n) || n < 0 || used + n > cap) {
        throw new BudgetError('Read cap exceeded');
      }
      used += n;
    },
  };
}

const oauth = 'https://oauth2.googleapis.com/token';

export async function accessToken({ fetch, serviceAccount, now = Date.now }) {
  let status;
  try {
    const { client_email, private_key } = serviceAccount;
    const iat = Math.floor(now() / 1000);
    const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/datastore' })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(client_email).setSubject(client_email).setAudience(oauth)
      .setIssuedAt(iat).setExpirationTime(iat + 3600)
      .sign(await importPKCS8(private_key, 'RS256'));
    const response = await fetch(oauth, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    status = response.status;
    if (response.ok) {
      const { access_token } = await response.json();
      if (typeof access_token === 'string' && access_token) return access_token;
    }
  } catch {
    // Signing and transport errors may contain credentials.
  }
  throw new Error(Number.isInteger(status) ? 'HTTP ' + status : 'Authentication failed');
}

function decodeFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeValue(value)]));
}

export function decodeValue(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) {
    const number = Number(v.integerValue);
    return Number.isSafeInteger(number) ? number : v.integerValue;
  }
  if ('doubleValue' in v) {
    const number = Number(v.doubleValue);
    return Number.isFinite(number) ? number : { $double: String(number) };
  }
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return { toMillis: () => Date.parse(v.timestampValue) };
  if ('mapValue' in v) return decodeFields(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(decodeValue);
  if ('geoPointValue' in v) return { latitude: 0, longitude: 0 };
  if ('referenceValue' in v) return { path: '' };
  if ('bytesValue' in v) return new Uint8Array();
  throw new Error('Unknown Firestore type');
}

function documentRoot(projectId) {
  if (typeof projectId !== 'string' || !/^[a-z0-9-]{6,30}$/.test(projectId)) {
    throw new Error('Invalid project ID');
  }
  return 'projects/' + projectId + '/databases/(default)/documents';
}

async function query(fetch, token, root, method, body) {
  let response, rows;
  try {
    response = await fetch('https://firestore.googleapis.com/v1/' + root + ':' + method, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.ok) rows = await response.json();
  } catch {
    throw new Error('Query failed');
  }
  if (!response.ok) throw new Error('HTTP ' + response.status);
  if (!Array.isArray(rows) || rows.some(row => row.error)) throw new Error('Query failed');
  return rows;
}

export async function countGroup({ fetch, token, projectId, collectionId }) {
  const rows = await query(fetch, token, documentRoot(projectId), 'runAggregationQuery', {
    structuredAggregationQuery: {
      structuredQuery: { from: [{ collectionId, allDescendants: true }] },
      aggregations: [{ alias: 'total', count: {} }],
    },
  });
  const results = rows.filter(row => row.result);
  const value = results[0]?.result.aggregateFields?.total?.integerValue;
  if (results.length !== 1 || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Invalid aggregation result');
  }
  return Number(value);
}

export async function* readGroup({ fetch, token, projectId, collectionId, budget, pageSize = 300 }) {
  const root = documentRoot(projectId);
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('Invalid page size');
  const structuredQuery = {
    from: [{ collectionId, allDescendants: true }],
    orderBy: [{ field: { fieldPath: '__name__' } }],
  };
  while (true) {
    const remaining = budget.cap - budget.used;
    if (remaining < 1) throw new BudgetError('Read cap exceeded');
    structuredQuery.limit = Math.min(pageSize, remaining);
    const rows = await query(fetch, token, root, 'runQuery', { structuredQuery });
    const docs = rows.map(row => row.document).filter(Boolean);
    budget.use(Math.max(1, docs.length));
    for (const { name, fields } of docs) {
      if (!name.startsWith(root + '/')) throw new Error('Invalid document path');
      const path = name.slice(root.length + 1);
      yield { path, id: path.split('/').at(-1), data: decodeFields(fields) };
    }
    if (docs.length < structuredQuery.limit) return;
    structuredQuery.startAt = { values: [{ referenceValue: docs.at(-1).name }], before: false };
  }
}
