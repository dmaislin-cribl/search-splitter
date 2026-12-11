// Easy or Expert mode, per user (UserPrefs.mode in KV, prefs/<user>). Easy is the default: New run
// picks the recommended chunks and run settings and shows only what was chosen and why; Expert shows
// every control. Read once per app load; every component that asks shares the answer.
import { useSyncExternalStore } from 'react';
import type { UserPrefs } from '../../shared/store';
import { store } from './clients';
import { currentUserKey } from './env';

export type Mode = 'easy' | 'expert';

let mode: Mode = 'easy';
let loaded: Promise<void> | undefined;
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

function load(): void {
  loaded ??= currentUserKey()
    .then((u) => store.userPrefs(u))
    .then((p) => {
      if (p.mode && p.mode !== mode) { mode = p.mode; emit(); }
    }, () => undefined);
}

/** The user's mode, and a setter that saves it. */
export function useMode(): [Mode, (m: Mode) => void] {
  load();
  const m = useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => mode);
  return [m, setMode];
}

export function setMode(next: Mode): void {
  if (next === mode) return;
  mode = next;
  emit();
  void currentUserKey().then(async (u) => {
    // Never save over preferences that couldn't be read.
    const p: UserPrefs = await store.userPrefs(u);
    await store.saveUserPrefs(u, { ...p, mode: next });
  }).catch(() => undefined);
}
