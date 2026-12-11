import { describe, expect, it } from 'vitest';
import { KvStore, RunStore } from '../shared/store';

describe('RunStore.settings cache', () => {
  function make() {
    let gets = 0;
    let saved: unknown;
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') { saved = JSON.parse(String(init.body)); return new Response('', { status: 200 }); }
      gets++;
      return saved ? new Response(JSON.stringify(saved), { status: 200 }) : new Response('', { status: 404 });
    }) as typeof fetch;
    return { store: new RunStore(new KvStore(fetchFn, 'http://x')), gets: () => gets };
  }

  it('shares one read across calls close together and re-reads after a save', async () => {
    const { store, gets } = make();
    const [a, b] = await Promise.all([store.settings(), store.settings()]);
    await store.settings();
    expect(gets()).toBe(1);
    expect(a).toEqual(b);
    a.pollIntervalSeconds = 999;
    expect((await store.settings()).pollIntervalSeconds).not.toBe(999);
    await store.saveSettings({ ...b, pollIntervalSeconds: 42 });
    expect((await store.settings()).pollIntervalSeconds).toBe(42);
    expect(gets()).toBe(2);
  });
});

describe('RunStore.userPrefs cache', () => {
  function make(failFirst = 0) {
    let gets = 0;
    let fails = failFirst;
    let saved: unknown;
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') { saved = JSON.parse(String(init.body)); return new Response('', { status: 200 }); }
      gets++;
      if (fails > 0) { fails--; return new Response('down', { status: 500 }); }
      return saved ? new Response(JSON.stringify(saved), { status: 200 }) : new Response('', { status: 404 });
    }) as typeof fetch;
    return { store: new RunStore(new KvStore(fetchFn, 'http://x')), gets: () => gets };
  }

  it('shares one read across a page, and a save is what the next read sees', async () => {
    const { store, gets } = make();
    await Promise.all([store.userPrefs('u'), store.userPrefs('u'), store.userPrefs('u')]);
    expect(gets()).toBe(1);
    const p = await store.userPrefs('u');
    p.mode = 'expert';
    expect((await store.userPrefs('u')).mode).toBeUndefined();
    await store.saveUserPrefs('u', { mode: 'expert', welcomeSeen: true });
    expect(await store.userPrefs('u')).toEqual({ mode: 'expert', welcomeSeen: true });
    expect(gets()).toBe(1);
  });

  it('never caches a failed read, so callers can\'t save over prefs they couldn\'t read', async () => {
    const { store, gets } = make(1);
    await expect(store.userPrefs('u')).rejects.toThrow(/HTTP 500/);
    expect(await store.userPrefs('u')).toEqual({});
    expect(gets()).toBe(2);
  });
});
