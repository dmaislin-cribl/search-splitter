import { useEffect, useRef, useState, type RefObject } from 'react';

export const prefersReducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * Time for an animated demo, looping from 0 to 1 every `periodMs`. It only ticks while the element is
 * on screen and the tab is visible. With reduced motion it starts paused on `still`.
 */
/** keepRunning: popped out into its own window, so this page being scrolled away or hidden does not pause it. */
export function useFlowClock(ref: RefObject<Element | null>, periodMs = 16_000, still = 0.45, keepRunning = false) {
  const reduced = useRef(prefersReducedMotion()).current;
  const [t, setT] = useState(reduced ? still : 0);
  const [playing, setPlaying] = useState(!reduced);
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { threshold: 0.1 });
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);

  useEffect(() => {
    if (!playing || (!visible && !keepRunning)) return;
    const step = 120;
    const id = setInterval(() => {
      if (document.hidden && !keepRunning) return;
      setT((x) => {
        const n = x + step / periodMs;
        return n >= 1.08 ? 0 : n; // hold the finished state briefly, then loop
      });
    }, step);
    return () => clearInterval(id);
  }, [playing, visible, periodMs, keepRunning]);

  return { t: Math.min(1, t), playing, setPlaying, restart: () => { setT(0); setPlaying(true); }, setT };
}
