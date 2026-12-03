import { fileURLToPath } from 'node:url';

import { defineProject } from 'vitest/config';

// The management UI's component and helper tests (jsdom). The root vitest config lists this
// directory as one of its projects, so `mise run check` runs them.
export default defineProject({
  resolve: {
    conditions: ['@adaptive/source'],
    alias: { '@': fileURLToPath(new URL('./resources/js', import.meta.url)) },
  },
  test: {
    name: 'management-ui',
    environment: 'jsdom',
    include: ['resources/js/**/*.test.{ts,tsx}'],
  },
});
