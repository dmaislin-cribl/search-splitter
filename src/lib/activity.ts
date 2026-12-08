import type { Run } from '../../shared/types';

/** The last few distinct log lines, a repeated one once with its count, so a retry loop stays one line. */
export function latestActivity(log: Run['log'], max = 3): Array<{ at: number; level: Run['log'][number]['level']; message: string; times: number }> {
  const out: Array<{ at: number; level: Run['log'][number]['level']; message: string; times: number }> = [];
  for (let i = log.length - 1; i >= 0 && i >= log.length - 500; i--) {
    const l = log[i];
    const seen = out.find((o) => o.message === l.message);
    if (seen) seen.times += 1;
    else if (out.length < max) out.push({ at: l.at, level: l.level, message: l.message, times: 1 });
  }
  return out;
}
