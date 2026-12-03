import { describe, expect, it } from 'vitest';

import { AdaptiveConfigError } from './errors.ts';
import { resolveRuntimeConfig } from './runtime-client.ts';
import { createAdaptiveServer } from './server.ts';
import { TEST_SECRET_HEX } from './testing.ts';

const config = (url: string, allowInsecureRemote?: boolean) => ({
  url,
  keyId: 'k1',
  secret: TEST_SECRET_HEX,
  ...(allowInsecureRemote === undefined ? {} : { allowInsecureRemote }),
});

describe('resolveRuntimeConfig: plain http only to loopback by default', () => {
  it.each([
    'http://127.0.0.1:7171',
    'http://127.255.0.9:7171',
    'http://127.1:7171',
    'http://localhost:7171',
    'http://[::1]:7171',
    'https://runtime.internal:7171',
    'https://10.0.0.5',
  ])('accepts %s', (url) => {
    expect(resolveRuntimeConfig(config(url)).origin).toBe(new URL(url).origin);
  });

  it.each([
    'http://runtime:7171',
    'http://10.0.0.5:7171',
    'http://128.0.0.1:7171',
    'http://localhost.evil.test:7171',
    'http://127.0.0.1.nip.io:7171',
    'http://[::ffff:127.0.0.1]:7171',
    'http://[::2]:7171',
    'http://0.0.0.0:7171',
  ])('refuses %s without allowInsecureRemote', (url) => {
    expect(() => resolveRuntimeConfig(config(url))).toThrow(/allowInsecureRemote/);
    expect(() => resolveRuntimeConfig(config(url, false))).toThrow(/allowInsecureRemote/);
    expect(resolveRuntimeConfig(config(url, true)).origin).toBe(new URL(url).origin);
  });

  it('surfaces as an AdaptiveConfigError at construction', () => {
    expect(() =>
      createAdaptiveServer({
        appId: 'app_1',
        environment: 'development',
        runtime: config('http://runtime:7171'),
      }),
    ).toThrow(AdaptiveConfigError);
  });

  it('refuses a non-boolean opt-in', () => {
    const options = { ...config('http://runtime:7171'), allowInsecureRemote: 'yes' };
    // @ts-expect-error -- a string is not the opt-in
    expect(() => resolveRuntimeConfig(options)).toThrow(/boolean/);
  });

  it('derives a response key distinct from the secret', () => {
    const resolved = resolveRuntimeConfig(config('http://127.0.0.1:7171'));
    expect(Buffer.from(resolved.responseKey).toString('hex')).not.toBe(TEST_SECRET_HEX);
    expect(resolved.responseKey).toHaveLength(32);
  });
});
