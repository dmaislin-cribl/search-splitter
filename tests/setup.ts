// Runs around every test file (vitest.config.ts setupFiles).
import { afterEach, expect } from 'vitest';
import { GUARD_VIOLATIONS } from './fakeCribl.ts';

// The app must never change Stream objects it didn't create. The fake refuses such writes and records
// them; a test that made one fails here even if the engine coped with the refusal.
afterEach(() => {
  const seen = GUARD_VIOLATIONS.splice(0);
  expect(seen, 'Stream writes outside the app\'s own objects').toEqual([]);
});
