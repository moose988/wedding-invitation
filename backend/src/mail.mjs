import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from './invoke.mjs';

// Album code emails: the reset link and the owner alerts. Sent through Amazon SES v2 SendEmail over a signed fetch,
// because @aws-sdk/client-sesv2 is not a dependency here. Credentials come from the environment Lambda provides.
// Nothing here logs: callers log failures with the error name only, never the address, the link or the body.

const RECIPIENT = /^[^\s@<>",;()[\]\\]+@[^\s@<>",;()[\]\\]+\.[^\s@<>",;()[\]\\]+$/;
export function createSesMailer({ region, from, fetchImpl = fetch, timeoutMs = 5000 }) {
  const signer = new SignatureV4({ service: 'ses', region, sha256: Sha256, credentials: async () => ({ accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN }) });
  const hostname = `email.${region}.amazonaws.com`, path = '/v2/email/outbound-emails';
  return async function sendMail({ to, subject, text, html }) {
    if (typeof to !== 'string' || to.length > 254 || !RECIPIENT.test(to)) throw Object.assign(new Error('Invalid recipient'), { name: 'MailError' });
    const part = data => ({ Data: data, Charset: 'UTF-8' });
    const body = JSON.stringify({ FromEmailAddress: from, Destination: { ToAddresses: [to] }, Content: { Simple: { Subject: part(subject), Body: { Text: part(text), ...(html ? { Html: part(html) } : {}) } } } });
    const signed = await signer.sign({ method: 'POST', protocol: 'https:', hostname, path, query: {}, headers: { host: hostname, 'content-type': 'application/json' }, body });
    const response = await fetchImpl(`https://${hostname}${path}`, { method: 'POST', headers: signed.headers, body, signal: AbortSignal.timeout(timeoutMs) });
    await response.text().catch(() => ''); // SES puts the recipient in some error bodies: read and drop
    if (response.status < 200 || response.status > 299) throw Object.assign(new Error(`SES answered ${response.status}`), { name: 'MailError' });
  };
}

// The reset link base must be a plain https page: no query, fragment or credentials, so the link we build is exactly
// `${base}?bucket=<id>#token=<token>` and nothing from the request (Host header) ever shapes it.
export function validLinkBase(base) {
  if (typeof base !== 'string' || base.includes('?') || base.includes('#')) return false;
  try { const u = new URL(base); return u.protocol === 'https:' && !u.username && !u.password && Boolean(u.hostname); } catch { return false; }
}
export const resetLink = (base, bucketId, token) => `${base}?bucket=${encodeURIComponent(bucketId)}#token=${token}`;

// "c***@gmail.com": enough for an owner to recognise their own address, not enough to learn someone else's.
export function maskEmail(address) {
  if (typeof address !== 'string') return null;
  const at = address.lastIndexOf('@');
  if (at < 1 || at === address.length - 1 || /\s/.test(address)) return null;
  return `${address[0]}***@${address.slice(at + 1)}`;
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Event names are typed by people: no control characters (no header or line tricks), and a sane length.
const cleanName = name => String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120) || 'your event';
// English first, then Arabic, each as its own paragraphs; HTML gets the Arabic part right to left.
function compose(subject, en, ar, link) {
  const text = [...en, '', ...ar, '', 'QD Events'].join('\n');
  const para = line => (line === link ? `<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>` : `<p>${escapeHtml(line)}</p>`);
  const html = `<div dir="ltr" lang="en">${en.filter(Boolean).map(para).join('')}</div><div dir="rtl" lang="ar">${ar.filter(Boolean).map(para).join('')}</div><p>QD Events</p>`;
  return { subject, text, html };
}

export function resetEmail({ link, eventName }) {
  const name = cleanName(eventName);
  return compose('Reset your album code | إعادة تعيين رمز الألبوم', [
    'Hello,',
    `Someone asked to reset the album code of "${name}" on QD Events.`,
    'To choose a new code, open this link within 30 minutes while signed in to your account:',
    link,
    'The link works once. Every owner of the event will be able to use the new code, and the reset page shows who they are.',
    'If you did not ask for this, ignore this email. Your code stays the same.',
  ], [
    'مرحبا،',
    `طلب أحدهم إعادة تعيين رمز ألبوم "${name}" على QD Events.`,
    'لاختيار رمز جديد، افتح هذا الرابط خلال 30 دقيقة وأنت مسجل الدخول إلى حسابك:',
    link,
    'يعمل الرابط مرة واحدة فقط. سيتمكن جميع أصحاب المناسبة من استخدام الرمز الجديد، وتوضح صفحة إعادة التعيين من هم.',
    'إذا لم تطلب ذلك، تجاهل هذه الرسالة. سيبقى رمزك كما هو.',
  ], link);
}

export function lockoutEmail({ eventName, count = 1 }) {
  const name = cleanName(eventName), times = count === 1 ? 'This happened once in the last day.' : `This happened ${count} times in the last day.`;
  return compose('Album code entered wrong too many times | إدخال خاطئ متكرر لرمز الألبوم', [
    'Hello,',
    `The album code of "${name}" was entered wrong too many times, so that account has to wait before it can try again. ${times}`,
    'Your photos stay locked. If this was not you or another owner of the event, change the code from the event page.',
    'If you forgot the code, you can reset it by email from the same page.',
  ], [
    'مرحبا،',
    `تم إدخال رمز ألبوم "${name}" بشكل خاطئ عدة مرات، لذلك يجب على ذلك الحساب الانتظار قبل المحاولة مرة أخرى. عدد المرات خلال آخر يوم: ${count}.`,
    'ما زالت صورك مقفلة. إذا لم يكن ذلك أنت أو أحد أصحاب المناسبة، غيّر الرمز من صفحة المناسبة.',
    'إذا نسيت الرمز، يمكنك إعادة تعيينه عبر البريد الإلكتروني من الصفحة نفسها.',
  ]);
}

export function ownerAddedEmail({ eventName }) {
  const name = cleanName(eventName);
  return compose('A new owner was added to your event | تمت إضافة مالك جديد إلى مناسبتك', [
    'Hello,',
    `A new owner was added to "${name}" on QD Events.`,
    'They cannot open the album with your current code. If the code is reset by email, every owner at that time, including them, will be able to use the new code.',
    'If you did not expect this, contact QD Events.',
  ], [
    'مرحبا،',
    `تمت إضافة مالك جديد إلى "${name}" على QD Events.`,
    'لا يمكنه فتح الألبوم بالرمز الحالي. إذا أعيد تعيين الرمز عبر البريد الإلكتروني، سيتمكن جميع الأصحاب في ذلك الوقت، ومنهم هذا المالك، من استخدام الرمز الجديد.',
    'إذا لم تكن تتوقع ذلك، تواصل مع QD Events.',
  ]);
}
