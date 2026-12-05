import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EachformConfigError } from './errors.ts';
import { projectConfig } from './project-config.ts';
import { createEachformServer } from './server.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'eachform-project-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const project = (value: unknown): void =>
  writeFileSync(join(dir, 'eachform.json'), JSON.stringify(value));

describe('projectConfig', () => {
  it('reads app, environment and origin from eachform.json', () => {
    project({ app: 'demo', environment: 'development', origin: 'http://localhost:3000', x: 1 });
    expect(projectConfig({ cwd: dir, env: {} })).toEqual({
      appId: 'demo',
      environment: 'development',
      runtime: undefined,
      slotRoute: { allowedOrigins: ['http://localhost:3000'] },
      installationIndex: undefined,
      guardFleet: undefined,
    });
  });

  it('lets the environment override the file, and the runtime come from its variables', () => {
    project({ app: 'demo', environment: 'development', origin: 'http://localhost:3000' });
    const config = projectConfig({
      cwd: dir,
      env: {
        EACHFORM_ENVIRONMENT: 'production',
        APP_ORIGIN: 'https://app.example.com',
        EACHFORM_RUNTIME_URL: 'http://127.0.0.1:7171',
        EACHFORM_RUNTIME_KEY_ID: 'k1',
        EACHFORM_RUNTIME_SECRET: 'a'.repeat(64),
      },
    });
    expect(config).toMatchObject({
      appId: 'demo',
      environment: 'production',
      slotRoute: { allowedOrigins: ['https://app.example.com'] },
      runtime: { url: 'http://127.0.0.1:7171', keyId: 'k1' },
    });
    // It spreads into a working server.
    const eachform = createEachformServer({ ...config, resolveUser: () => null });
    expect(eachform.environment).toBe('production');
    eachform.close();
  });

  it('works from the environment alone, and says what to do without either', () => {
    expect(
      projectConfig({ cwd: dir, env: { EACHFORM_APP: 'demo', EACHFORM_ENVIRONMENT: 'ci' } }),
    ).toMatchObject({ appId: 'demo', environment: 'ci', slotRoute: {} });
    expect(() => projectConfig({ cwd: dir, env: {} })).toThrow(/npx eachform link/u);
  });

  it('refuses an invalid file and an origin with a path', () => {
    writeFileSync(join(dir, 'eachform.json'), '{');
    expect(() => projectConfig({ cwd: dir, env: {} })).toThrow(EachformConfigError);
    project({ app: 7, environment: 'development' });
    expect(() => projectConfig({ cwd: dir, env: {} })).toThrow(/"app" must be a string/u);
    project({ app: 'demo', environment: 'development', origin: 'http://localhost:3000/app' });
    expect(() => projectConfig({ cwd: dir, env: {} })).toThrow(/not an origin/u);
  });

  it('reads another file named by EACHFORM_PROJECT', () => {
    writeFileSync(join(dir, 'other.json'), JSON.stringify({ app: 'b', environment: 'e' }));
    expect(projectConfig({ cwd: dir, env: { EACHFORM_PROJECT: 'other.json' } })).toMatchObject({
      appId: 'b',
    });
  });
});
