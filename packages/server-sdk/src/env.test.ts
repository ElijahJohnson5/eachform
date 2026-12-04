// F14: the "no runtime" warning used to print at import, once per `next build` worker. The SDK
// now reads the settings without logging and warns once, at the first call that needs them.
import { describe, expect, it } from 'vitest';

import { runtimeFromEnv } from './env.ts';
import { EachformConfigError } from './errors.ts';
import { createEachformServer } from './server.ts';
import { COMPLETION_INPUT_SCHEMA, TENANT_A, captureLogger, completionInput } from './testing.ts';

describe('runtimeFromEnv', () => {
  it('reads the three variables', () => {
    expect(
      runtimeFromEnv({
        EACHFORM_RUNTIME_URL: 'http://127.0.0.1:7171',
        EACHFORM_RUNTIME_KEY_ID: 'dev-1',
        EACHFORM_RUNTIME_SECRET: 'ab'.repeat(32),
      }),
    ).toEqual({ url: 'http://127.0.0.1:7171', keyId: 'dev-1', secret: 'ab'.repeat(32) });
  });

  it('is undefined when none is set, and refuses a half configuration', () => {
    expect(runtimeFromEnv({})).toBeUndefined();
    expect(runtimeFromEnv({ EACHFORM_RUNTIME_URL: '' })).toBeUndefined();
    expect(() => runtimeFromEnv({ EACHFORM_RUNTIME_URL: 'http://127.0.0.1:7171' })).toThrow(
      EachformConfigError,
    );
    expect(() => runtimeFromEnv({ EACHFORM_RUNTIME_SECRET: 'ab'.repeat(32) })).toThrow(
      /EACHFORM_RUNTIME_URL and EACHFORM_RUNTIME_KEY_ID/,
    );
  });

  it('never puts the secret in an error message', () => {
    const secret = 'cd'.repeat(32);
    expect(() => runtimeFromEnv({ EACHFORM_RUNTIME_SECRET: secret })).toThrow(
      expect.not.objectContaining({ message: expect.stringContaining(secret) }),
    );
  });
});

describe('without a runtime', () => {
  it('logs nothing at construction and warns once at the first call that needs it', async () => {
    const capture = captureLogger();
    const eachform = createEachformServer({
      appId: 'app_1',
      environment: 'development',
      runtime: runtimeFromEnv({}),
      logger: capture.logger,
    });
    const guard = eachform.hook('job.beforeComplete', {
      version: '1.0.0',
      description: 'x',
      input: COMPLETION_INPUT_SCHEMA,
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
    });
    expect(capture.events).toEqual([]);
    for (let i = 0; i < 3; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose
      const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
      expect(decision).toMatchObject({ allowed: false, unavailable: { kind: 'not_configured' } });
    }
    const warnings = capture.events.filter((e) => e.event === 'eachform.runtime.not_configured');
    expect(warnings).toHaveLength(1);
  });
});
