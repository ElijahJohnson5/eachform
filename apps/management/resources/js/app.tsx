import '../css/app.css';
import { createInertiaApp, router } from '@inertiajs/react';

import { applyTheme, storedTheme } from '@/lib/theme.ts';

// An explicit light or dark choice, before the first render; the default follows the system.
applyTheme(storedTheme());

void createInertiaApp({
  serverHead: true,
  progress: {
    color: '#5b36e0',
  },
});

if (import.meta.env.DEV && typeof document !== 'undefined') {
  document.addEventListener('laravel:restarted', (event) => {
    event.preventDefault();
    router.reload();
  });
}
