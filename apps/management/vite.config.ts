import inertia from '@inertiajs/vite';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import laravel from 'laravel-vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    laravel({
      input: 'resources/js/app.tsx',
      refresh: ['resources/views/**'],
      // The Rust server uses HTTP by default.
      detectTls: false,
    }),
    inertia(),
    react(),
    tailwindcss(),
  ],
  resolve: {
    // The preview renders with the shared `@adaptive/react` renderer from its TypeScript
    // source (the workspace's `@adaptive/source` export), so no prebuilt dist/ is needed.
    conditions: ['@adaptive/source', 'module', 'browser', 'development|production'],
  },
  server: {
    host: 'localhost',
    // The app writes to storage/ and Cargo to target/: neither is a change to the frontend.
    watch: { ignored: ['**/storage/**', '**/target/**'] },
  },
});
