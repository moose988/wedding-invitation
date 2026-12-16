import { createHash, createHmac } from 'node:crypto';

const RECIPIENT = /^[^\s@<>",;()[\]\\]+@[^\s@<>",;()[\]\\]+\.[^\s@<>",;()[\]\\]+$/;
const sha256 = data => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

class MailError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MailError';
  }
}

// Callers supply the canonical path and query and lower case header names.
export function signV4({ method, path, query = '', headers, body = '', region, service, accessKeyId, secretAccessKey }) {
  const timestamp = headers['x-amz-date'];
  const date = timestamp.slice(0, 8);
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(';');
  const canonicalHeaders = names.map(name => name + ':' + headers[name].trim().replace(/\s+/g, ' ') + '\n').join('');
  const request = [method, path, query, canonicalHeaders, signedHeaders, sha256(body)].join('\n');
  const scope = [date, region, service, 'aws4_request'];
  const algorithm = 'AWS4-HMAC-SHA256';
  const stringToSign = [algorithm, timestamp, scope.join('/'), sha256(request)].join('\n');
  const key = scope.reduce(hmac, 'AWS4' + secretAccessKey);
  const signature = hmac(key, stringToSign).toString('hex');
  const authorization = algorithm + ' Credential=' + accessKeyId + '/' + scope.join('/') +
    ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
  return { signature, authorization };
}

export function createAdminMailer({ region, from, accessKeyId, secretAccessKey, fetchImpl = fetch,
  timeoutMs = 5000, now = () => new Date() }) {
  const host = 'email.' + region + '.amazonaws.com';
  const path = '/v2/email/outbound-emails';
  const part = Data => ({ Data, Charset: 'UTF-8' });
  return async function sendMail({ to, subject, text }) {
    if (typeof to !== 'string' || to.length > 254 || !RECIPIENT.test(to)) throw new MailError('Invalid recipient');
    let status;
    try {
      const body = JSON.stringify({
        FromEmailAddress: from,
        Destination: { ToAddresses: [to] },
        Content: { Simple: { Subject: part(subject), Body: { Text: part(text) } } }
      });
      const headers = {
        host, 'content-type': 'application/json',
        'x-amz-date': now().toISOString().replace(/[:-]|\.\d{3}/g, ''),
        'x-amz-content-sha256': sha256(body)
      };
      headers.Authorization = signV4({ method: 'POST', path, headers, body, service: 'ses',
        region, accessKeyId, secretAccessKey }).authorization;
      const response = await fetchImpl('https://' + host + path, {
        method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual'
      });
      status = response.status;
      await response.text().catch(() => '');
    } catch {
      throw new MailError('Mail request failed');
    }
    if (status < 200 || status >= 300) throw new MailError('SES answered ' + status);
  };
}
