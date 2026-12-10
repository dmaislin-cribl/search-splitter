import { describe, expect, it } from 'vitest';
import { validateConfig, validateSetup } from '../shared/runs.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { config } from './helpers.ts';

describe('Still needed: each problem names the New run step it is fixed on', () => {
  it('tags data, time, run, delivery and notify problems with their step', () => {
    const c = config({
      name: '',
      latest: 0,
      concurrency: 0,
      delivery: 'direct',
      send: undefined,
      alert: { on: 'always', notify: [{ id: 'mail', type: 'smtp' }] },
    });
    const by = (step: number) => validateSetup(c, DEFAULT_SETTINGS).filter((i) => i.step === step).map((i) => i.message).join(' | ');
    expect(by(0)).toMatch(/Give the run a name/);
    expect(by(1)).toMatch(/end time must be after the start time/);
    expect(by(1)).toMatch(/parallel searches at a time/);
    expect(by(2)).toMatch(/Choose where to send the events/);
    expect(by(3)).toMatch(/Alert: Email target "mail" needs at least one recipient/);
    expect(validateConfig(c, DEFAULT_SETTINGS)).toEqual(validateSetup(c, DEFAULT_SETTINGS).map((i) => i.message));
  });
});
