// After sign-in, the login page may send people back to TWO pages only, on this site: a Photo Bucket management page, or
// the album code reset page (the emailed link's token waits in this tab's sessionStorage, never in the URL).
// Anything else (other sites, other pages, odd ids) is ignored so the link can never be used as an open redirect.
export function photoBucketReturn(raw, base) {
  try {
    if (!raw || raw.length > 300) return '';
    const url = new URL(raw, base);
    const page = /\/photo-bucket-(manage|reset)(\.html)?$/.exec(url.pathname)?.[1];
    if (url.origin !== new URL(base).origin || !page) return '';
    const id = url.searchParams.get('bucket');
    return /^[a-zA-Z0-9_-]{1,80}$/.test(id || '') ? `./photo-bucket-${page}.html?bucket=${encodeURIComponent(id)}` : '';
  } catch { return ''; }
}
// auth.js calls loginWithReturn() without arguments. Each document can choose its login before checking the session.
let defaultLoginPage = './dashboard-login.html';
export function setLoginPage(loginPage) { defaultLoginPage = loginPage; }
export const loginWithReturn = (page = location, loginPage = defaultLoginPage) => `${loginPage}?message=session-required&next=${encodeURIComponent(page.pathname.split('/').pop() + page.search)}`;
// A customer who has exactly one Photo Bucket is sent straight to it right after signing in.
export function soleBucketTarget(buckets) {
  const id = Array.isArray(buckets) && buckets.length === 1 ? buckets[0]?.id : '';
  return /^[a-zA-Z0-9_-]{1,80}$/.test(id || '') ? `./photo-bucket-manage.html?bucket=${encodeURIComponent(id)}` : '';
}
