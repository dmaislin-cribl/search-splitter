import { describe, expect, it } from 'vitest';
import { DELIVERY_GUIDE, DELIVERY_ORDER } from '../shared/deliveryGuide.ts';
import { METHOD_LABEL } from '../shared/flowModel.ts';
import { TEMPLATES } from '../src/lib/templates.ts';

describe('delivery guide', () => {
  it('explains every delivery method the diagram and New run offer', () => {
    expect(new Set(DELIVERY_ORDER)).toEqual(new Set(Object.keys(METHOD_LABEL)));
    for (const k of DELIVERY_ORDER) {
      const g = DELIVERY_GUIDE[k];
      expect(g.label).toBe(METHOD_LABEL[k]);
      for (const part of [g.bestFor, g.what, g.why, g.watch, g.after]) expect(part.length).toBeGreaterThan(10);
    }
  });

  it('covers every goal, and goals stay distinct even when they share a delivery', () => {
    for (const t of TEMPLATES) expect(DELIVERY_GUIDE[t.delivery]).toBeDefined();
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(TEMPLATES.length);
    // Summarize and Search a long range both use Search only: New run tracks the goal id, not the delivery.
    expect(TEMPLATES.filter((t) => t.delivery === 'search').map((t) => t.id)).toEqual(['summarize', 'search']);
  });
});
