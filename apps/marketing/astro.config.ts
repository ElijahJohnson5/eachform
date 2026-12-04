import react from '@astrojs/react';
import sitemap from '@astrojs/sitemap';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'astro/config';

import { SITE_URL } from './src/lib/site-url.ts';

// The early-access form posts to a hosted form service; the policy allows that one origin.
const formEndpoint = process.env['PUBLIC_EARLY_ACCESS_ENDPOINT']?.trim();
const formOrigin = formEndpoint ? new URL(formEndpoint).origin : undefined;
const formSource = formOrigin === undefined ? '' : ` ${formOrigin}`;

// Fully static: every route is HTML in dist/ at build time. No SSR adapter, server, database or
// Eachform service is involved; React hydrates only the concept demo and the code tabs.
export default defineConfig({
  site: SITE_URL,
  output: 'static',
  // Tests build a second copy with a fake form endpoint into another directory.
  outDir: process.env['EACHFORM_MARKETING_OUT_DIR'] ?? './dist',
  // /product -> dist/product/index.html, linked and canonicalised as /product/ (static hosts and
  // Cloudflare's default html_handling serve that without a redirect chain).
  trailingSlash: 'always',
  build: { format: 'directory' },
  integrations: [
    react(),
    sitemap({
      // The not-found page is never a destination.
      filter: (page) => !page.endsWith('/404/'),
    }),
  ],
  vite: { plugins: [tailwindcss()] },
  // No Markdown here. Code samples use <Code> with a transformer that swaps Shiki's inline
  // styles for classes (src/lib/code-theme.ts), which the CSP below allows.
  markdown: { syntaxHighlight: false },
  // Content-Security-Policy as a <meta> tag with hashes of every inline script and style Astro
  // emits. Headers a meta tag can't carry (frame-ancestors and friends) are in public/_headers.
  security: {
    csp: {
      directives: [
        "default-src 'self'",
        "img-src 'self' data:",
        "font-src 'self'",
        `connect-src 'self'${formSource}`,
        `form-action 'self'${formSource}`,
        "base-uri 'self'",
        "object-src 'none'",
      ],
    },
  },
  devToolbar: { enabled: false },
});
