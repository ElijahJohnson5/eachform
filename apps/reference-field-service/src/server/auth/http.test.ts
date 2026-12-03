import { describe, expect, it } from 'vitest';

import { isSafeMethod, isSameOriginRequest, readBearerToken, readCookie } from './http.ts';

describe('readCookie', () => {
  it('finds a cookie among others and decodes it', () => {
    expect(readCookie('a=1; fs_session=abc%3D; b=2', 'fs_session')).toBe('abc=');
  });

  it('returns undefined when absent or malformed', () => {
    expect(readCookie(null, 'fs_session')).toBeUndefined();
    expect(readCookie('fs_sessionx=1; other', 'fs_session')).toBeUndefined();
    expect(readCookie('fs_session=%E0%A4%A', 'fs_session')).toBeUndefined();
  });
});

describe('readBearerToken', () => {
  it('distinguishes absent, valid and unusable Authorization headers', () => {
    expect(readBearerToken(null)).toBeNull();
    expect(readBearerToken('Bearer fst_abc')).toBe('fst_abc');
    expect(readBearerToken('bearer   fst_abc')).toBe('fst_abc');
    expect(readBearerToken('Basic dXNlcjpwYXNz')).toBeUndefined();
    expect(readBearerToken('Bearer')).toBeUndefined();
    expect(readBearerToken('Bearer a b')).toBeUndefined();
  });
});

describe('isSafeMethod', () => {
  it('treats only read methods as safe', () => {
    expect(isSafeMethod('GET')).toBe(true);
    expect(isSafeMethod('head')).toBe(true);
    expect(isSafeMethod('POST')).toBe(false);
    expect(isSafeMethod('DELETE')).toBe(false);
  });
});

const headers = (init: Record<string, string>) => new Headers(init);

describe('isSameOriginRequest', () => {
  it('accepts an Origin matching Host or X-Forwarded-Host', () => {
    expect(
      isSameOriginRequest(headers({ origin: 'http://localhost:3000', host: 'localhost:3000' })),
    ).toBe(true);
    expect(
      isSameOriginRequest(
        headers({
          origin: 'https://app.example',
          host: '10.0.0.5:3000',
          'x-forwarded-host': 'app.example',
        }),
      ),
    ).toBe(true);
  });

  it('rejects other origins, opaque origins and garbage', () => {
    expect(
      isSameOriginRequest(headers({ origin: 'https://evil.example', host: 'app.example' })),
    ).toBe(false);
    expect(isSameOriginRequest(headers({ origin: 'null', host: 'app.example' }))).toBe(false);
    expect(isSameOriginRequest(headers({ origin: 'not a url', host: 'app.example' }))).toBe(false);
  });

  it('falls back to Sec-Fetch-Site without an Origin', () => {
    expect(
      isSameOriginRequest(headers({ host: 'app.example', 'sec-fetch-site': 'same-origin' })),
    ).toBe(true);
    expect(
      isSameOriginRequest(headers({ host: 'app.example', 'sec-fetch-site': 'cross-site' })),
    ).toBe(false);
    expect(isSameOriginRequest(headers({ host: 'app.example' }))).toBe(false);
  });
});
