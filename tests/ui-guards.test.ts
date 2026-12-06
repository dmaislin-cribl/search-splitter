import { describe, expect, it } from 'vitest';
import app from '../src/App.tsx?raw';

// A plain <a href> reloads the sandboxed iframe, and inside Cribl that reload shows a blank frame.
describe('navigation stays inside the app', () => {
  it('routes every side-menu item through React Router', () => {
    const items = app.match(/<VerticalNavigation\.Item\b[^>]*>/g) ?? [];
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) if (/\bhref=/.test(item)) expect(item).toContain('as={NavLink}');
  });
});

// Capra's Table throws "Cell count must match column count" when an action cell renders nothing.
describe('table action cells always render', () => {
  const pages = import.meta.glob('../src/**/*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
  it('never returns null or a bare && from renderActionColumn', () => {
    let checked = 0;
    for (const [file, src] of Object.entries(pages)) {
      for (const m of src.matchAll(/renderActionColumn=\{\(\w+\)\s*=>\s*([\s\S]{0,400})/g)) {
        checked++;
        const body = m[1].trimStart();
        if (body.startsWith('{')) continue; // block body: returns are checked by review
        // The expression up to its first JSX element decides what the cell returns.
        const head = body.replace(/^\(\s*/, '').split('<')[0];
        expect(head, file).not.toMatch(/&&\s*$/);
        expect(body.split('\n')[0] + body.split('\n')[1], file).not.toMatch(/\?\s*null\b|:\s*null\b/);
      }
    }
    expect(checked).toBeGreaterThan(3);
  });
});
