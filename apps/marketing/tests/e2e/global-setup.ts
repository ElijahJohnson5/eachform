import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { TestProject } from 'vitest/node';

import { serveStatic, type StaticSite } from './static-server.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The site as CI builds it: no form endpoint, not indexable. */
    siteOrigin: string;
    /** The same site built with a fake form endpoint, to test the live form's states. */
    formSiteOrigin: string;
  }
}

export const FAKE_FORM_ENDPOINT = 'https://forms.example.test/f/eachform';

const app = fileURLToPath(new URL('../..', import.meta.url));
const astro = fileURLToPath(new URL('../../node_modules/.bin/astro', import.meta.url));

function build(outDir: string, env: Record<string, string>) {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('PUBLIC_')),
  );
  execFileSync(astro, ['build'], {
    cwd: app,
    stdio: 'pipe',
    env: { ...clean, ASTRO_TELEMETRY_DISABLED: '1', EACHFORM_MARKETING_OUT_DIR: outDir, ...env },
  });
}

let sites: StaticSite[] = [];

export async function setup(project: TestProject) {
  build('./dist', {});
  build('./dist-e2e-form', {
    PUBLIC_EARLY_ACCESS_ENDPOINT: FAKE_FORM_ENDPOINT,
    PUBLIC_EARLY_ACCESS_PROCESSOR: 'Example Forms',
    PUBLIC_EARLY_ACCESS_RETENTION: 'Test builds keep nothing.',
    PUBLIC_CONTACT_EMAIL: 'hello@example.test',
  });
  sites = await Promise.all([serveStatic(`${app}/dist`), serveStatic(`${app}/dist-e2e-form`)]);
  const [site, formSite] = sites;
  if (site === undefined || formSite === undefined) throw new Error('static servers missing');
  project.provide('siteOrigin', site.origin);
  project.provide('formSiteOrigin', formSite.origin);
}

export async function teardown() {
  await Promise.all(sites.map((site) => site.close()));
}
