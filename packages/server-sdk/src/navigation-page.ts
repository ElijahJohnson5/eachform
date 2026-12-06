// What a browser sees if it ever navigates to the Eachform route itself, e.g. a form sent by the
// browser before the page's script ran, or a route URL opened in a tab: a short page in words,
// never a raw JSON problem document. Nothing runs; the SDK's own requests (fetch) are unchanged.

/** Whether `request` is a top-level browser navigation rather than the SDK's own fetch. */
export function isNavigation(request: Request): boolean {
  const mode = request.headers.get('sec-fetch-mode');
  if (mode !== null) return mode === 'navigate';
  // Browsers without Fetch Metadata: the SDK always sends its header and asks for JSON.
  return (
    request.headers.get('x-eachform-request') === null &&
    (request.headers.get('accept') ?? '').includes('text/html')
  );
}

/** The same-origin page the browser came from (path and query), if it says so. */
function cameFrom(request: Request): string | null {
  const referer = request.headers.get('referer');
  if (referer === null) return null;
  try {
    const from = new URL(referer);
    if (from.origin !== new URL(request.url).origin) return null;
    return `${from.pathname}${from.search}`;
  } catch {
    return null;
  }
}

const escapeHtml = (text: string): string =>
  text.replaceAll(/[&<>"']/g, (c) => `&#${c.codePointAt(0) ?? 0};`);

/** A 400 page that says nothing was saved and leads back to the page the browser came from. */
export function navigationPage(request: Request): Response {
  const back = cameFrom(request);
  const link =
    back === null
      ? '<a href="/">Go to the start page</a>'
      : `<a href="${escapeHtml(back)}">Go back to the page</a>`;
  const body = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nothing was saved</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#0f172a}a{color:#1d4ed8}@media (prefers-color-scheme:dark){body{background:#0f172a;color:#e2e8f0}a{color:#93c5fd}}</style>
</head><body><main><h1>Nothing was saved</h1>
<p>The page wasn’t ready when this was sent, so nothing was saved. Go back, wait for the page to load and try again.</p>
<p>${link}</p></main></body></html>`;
  return new Response(body, {
    status: 400,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
