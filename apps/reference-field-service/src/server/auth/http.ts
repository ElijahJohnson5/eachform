// Request helpers shared by the REST API. No framework or database imports, so they are unit tested
// in isolation.

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isSafeMethod(method: string): boolean {
  return SAFE_METHODS.has(method.toUpperCase());
}

/** Value of one cookie from a `Cookie` header, or undefined. */
export function readCookie(cookieHeader: string | null, name: string): string | undefined {
  if (cookieHeader === null) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** The token from `Authorization: Bearer <token>`, `null` if the header is absent. */
export function readBearerToken(authorization: string | null): string | null | undefined {
  if (authorization === null) return null;
  const match = /^Bearer[ ]+([^\s]+)\s*$/i.exec(authorization);
  // undefined: an Authorization header that is not a usable bearer token.
  return match?.[1] ?? undefined;
}

/**
 * CSRF check for cookie-authenticated, state-changing requests: the browser-supplied `Origin`
 * must match the host the request was sent to (`X-Forwarded-Host` first, as set by a reverse
 * proxy, then `Host`). Without an `Origin`, only `Sec-Fetch-Site: same-origin` is accepted.
 */
export function isSameOriginRequest(headers: Headers): boolean {
  const origin = headers.get('origin');
  const host = headers.get('x-forwarded-host')?.split(',')[0]?.trim() ?? headers.get('host');
  if (origin !== null) {
    if (origin === 'null' || host === null) return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  return headers.get('sec-fetch-site') === 'same-origin';
}
