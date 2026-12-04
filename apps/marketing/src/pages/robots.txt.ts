import type { APIRoute } from 'astro';

import { site } from '../lib/site-config.ts';

/** Production deploys (PUBLIC_SITE_INDEXABLE=true) allow crawling; every other build refuses it. */
export const GET: APIRoute = () =>
  new Response(
    site.indexable
      ? `User-agent: *\nAllow: /\n\nSitemap: ${site.url}/sitemap-index.xml\n`
      : 'User-agent: *\nDisallow: /\n',
    { headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
  );
