/**
 * Vitest setup (node project, `vitest.config.ts`): every test starts with a manual SDK deadline
 * clock, so no test passes or fails on how busy the machine is (`test-clock.ts`). A test about a
 * timeout advances that clock; a test that needs real time calls `useRealDeadlines()`.
 */

import { afterEach, beforeEach } from 'vitest';

import { installManualDeadlines, useRealDeadlines } from './test-clock.ts';

beforeEach(() => {
  installManualDeadlines();
});

afterEach(() => {
  useRealDeadlines();
});
