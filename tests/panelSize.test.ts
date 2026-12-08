import { describe, expect, it } from 'vitest';
import { PANEL_WIDTH, PRESET_WIDTH, parseSize, sizeToWidth, widthToSize } from '../src/lib/panelSize.ts';

describe('diagram width slider', () => {
  it('snaps to the step, clamps at the low end, and the top end is Full width', () => {
    expect(widthToSize(1087)).toBe(1080);
    expect(widthToSize(100)).toBe(PANEL_WIDTH.min);
    expect(widthToSize(PANEL_WIDTH.max)).toBe('full');
    expect(widthToSize(Number.NaN)).toBe('full');
  });

  it('presets sit on the slider at their CSS widths', () => {
    expect(sizeToWidth('medium')).toBe(900);
    expect(sizeToWidth('full')).toBe(PANEL_WIDTH.max);
    expect(sizeToWidth(1180)).toBe(1180);
    expect(PRESET_WIDTH.large).toBe(1240);
  });

  it('reads saved sizes: old preset names and slider widths saved as text', () => {
    expect(parseSize('large')).toBe('large');
    expect(parseSize('1080')).toBe(1080);
    expect(parseSize('99999')).toBe('full');
    expect(parseSize('huge')).toBeUndefined();
    expect(parseSize(undefined)).toBeUndefined();
  });
});
