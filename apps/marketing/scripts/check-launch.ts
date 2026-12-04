/**
 * Launch gate for a production deploy of eachform.io. Run with the production environment
 * after `pnpm run build`:
 *
 *   PUBLIC_SITE_INDEXABLE=true PUBLIC_EARLY_ACCESS_ENDPOINT=... pnpm run check:launch
 *
 * Fails with every missing owner decision listed. Passing it is necessary, not sufficient: a real
 * end-to-end form submission and an owner review of the privacy page are still required.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const required: Record<string, string> = {
  PUBLIC_SITE_INDEXABLE: 'must be "true" so the production site may be indexed',
  PUBLIC_EARLY_ACCESS_ENDPOINT: 'the hosted form endpoint that receives applications',
  PUBLIC_EARLY_ACCESS_PROCESSOR: 'the form service the privacy page names',
  PUBLIC_EARLY_ACCESS_RETENTION: 'how long applications are kept, as the privacy page states it',
  PUBLIC_CONTACT_EMAIL: 'a monitored address for applicants and privacy requests',
  PUBLIC_SITE_OPERATOR: 'the legal entity that operates the site, named on the privacy page',
  PUBLIC_HOSTING_PROVIDER: 'the host the privacy page names (for example Cloudflare)',
};

const blockers: string[] = [];
for (const [name, why] of Object.entries(required)) {
  const value = process.env[name]?.trim();
  if (value === undefined || value === '') blockers.push(`${name} is unset: ${why}`);
}
if (
  process.env['PUBLIC_SITE_INDEXABLE'] !== undefined &&
  process.env['PUBLIC_SITE_INDEXABLE'] !== 'true'
) {
  blockers.push('PUBLIC_SITE_INDEXABLE must be exactly "true"');
}
if (process.env['PUBLIC_EARLY_ACCESS_STUB'] === 'true') {
  blockers.push('PUBLIC_EARLY_ACCESS_STUB is set; the stub is for local development only');
}

const dist = (path: string) => fileURLToPath(new URL(`../dist/${path}`, import.meta.url));
try {
  const robots = await readFile(dist('robots.txt'), 'utf8');
  if (robots.includes('Disallow: /')) {
    blockers.push('dist/robots.txt blocks crawlers: rebuild with the production environment');
  }
  const form = await readFile(dist('early-access/index.html'), 'utf8');
  if (!form.includes('data-mode="live"')) {
    blockers.push('dist/early-access/ has no live form: rebuild with the production environment');
  }
} catch {
  blockers.push('dist/ is missing or incomplete: run `pnpm run build` first');
}

if (blockers.length > 0) {
  console.error(`Not ready to launch (${blockers.length}):\n- ${blockers.join('\n- ')}`);
  process.exit(1);
}
console.warn(
  'Configuration complete. Before launch: send a real application end to end, and have the owner review /privacy/.',
);
