import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Resolve workspace packages to their TypeScript source (see each package.json "exports").
    conditions: ['@adaptive/source'],
  },
  test: {
    // One project per test environment. `extends: true` inherits the root config (resolve
    // conditions above). Put a package in a DOM project instead of adding per-file pragmas.
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: [
            'packages/*/src/**/*.test.{ts,tsx}',
            'examples/features/*/hooks/**/*.test.ts',
            'tests/*/src/**/*.test.ts',
          ],
          exclude: [...configDefaults.exclude, 'packages/react-sdk/**'],
        },
      },
      {
        extends: true,
        test: {
          name: 'react-sdk',
          environment: 'jsdom',
          include: ['packages/react-sdk/src/**/*.test.{ts,tsx}'],
        },
      },
    ],
  },
});
