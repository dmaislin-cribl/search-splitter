import { useCallback, useEffect, useState } from 'react';
import { currentUserKey } from './env';
import { store } from './clients';
import type { UserPrefs } from '../../shared/store';

export type PanelSize = 'small' | 'medium' | 'large' | 'full';
export const PANEL_SIZES: { key: PanelSize; text: string }[] = [
  { key: 'small', text: 'S' },
  { key: 'medium', text: 'M' },
  { key: 'large', text: 'L' },
  { key: 'full', text: 'Full width' },
];
const isSize = (v: unknown): v is PanelSize => PANEL_SIZES.some((s) => s.key === v);

async function savePref(change: (p: UserPrefs) => UserPrefs): Promise<void> {
  const u = await currentUserKey();
  const p = await store.userPrefs(u).catch(() => ({}) as UserPrefs);
  await store.saveUserPrefs(u, change(p));
}

/**
 * A panel the user can minimize, restore and resize (the flow diagram), remembered per user and
 * place in the app's KV store (prefs/<user>.collapsed / .sizes); never in browser storage.
 */
export function usePanelView(key: string, defaultSize: PanelSize = 'medium') {
  const [collapsed, setCollapsed] = useState(false);
  const [size, setSizeState] = useState<PanelSize>(defaultSize);
  useEffect(() => {
    let live = true;
    void currentUserKey()
      .then((u) => store.userPrefs(u))
      .then((p) => {
        if (!live) return;
        const c = p.collapsed?.[key];
        if (typeof c === 'boolean') setCollapsed(c);
        const s = p.sizes?.[key];
        if (isSize(s)) setSizeState(s);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [key]);
  const toggle = useCallback(() => {
    setCollapsed((was) => {
      const next = !was;
      void savePref((p) => ({ ...p, collapsed: { ...p.collapsed, [key]: next } })).catch(() => undefined);
      return next;
    });
  }, [key]);
  const setSize = useCallback((s: PanelSize) => {
    setSizeState(s);
    void savePref((p) => ({ ...p, sizes: { ...p.sizes, [key]: s } })).catch(() => undefined);
  }, [key]);
  return { collapsed, toggle, size, setSize };
}

/** Just minimize and restore. */
export function useCollapsed(key: string): [boolean, () => void] {
  const v = usePanelView(key);
  return [v.collapsed, v.toggle];
}
