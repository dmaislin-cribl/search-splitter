// Diagram sizes: S / M / L / Full width presets and the width slider (1.3.22). Pure, for tests.

export type PresetSize = 'small' | 'medium' | 'large' | 'full';
/** A preset, or a width in pixels picked with the size slider (1.3.22). */
export type PanelSize = PresetSize | number;
export const PANEL_SIZES: { key: PresetSize; text: string }[] = [
  { key: 'small', text: 'S' },
  { key: 'medium', text: 'M' },
  { key: 'large', text: 'L' },
  { key: 'full', text: 'Full width' },
];
/** The size slider's range in pixels; the top end means Full width. */
export const PANEL_WIDTH = { min: 480, max: 1800, step: 20 } as const;
/** Each preset's width in pixels (App.css .flow-size-*); Full width sits at the slider's top end. */
export const PRESET_WIDTH: Record<PresetSize, number> = { small: 640, medium: 900, large: 1240, full: PANEL_WIDTH.max };
export const isPreset = (v: unknown): v is PresetSize => PANEL_SIZES.some((s) => s.key === v);
/** A slider value as a size: the top end is Full width, anything else is clamped and snapped to the step. */
export function widthToSize(px: number): PanelSize {
  if (!Number.isFinite(px) || px >= PANEL_WIDTH.max) return 'full';
  const snapped = Math.round(px / PANEL_WIDTH.step) * PANEL_WIDTH.step;
  return Math.max(PANEL_WIDTH.min, snapped);
}
export const sizeToWidth = (s: PanelSize): number => (typeof s === 'number' ? s : PRESET_WIDTH[s]);
/** A saved size ("medium", or "1080" for a slider width) back as a size. */
export function parseSize(v: unknown): PanelSize | undefined {
  if (isPreset(v)) return v;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) ? widthToSize(n) : undefined;
}
