import { useCallback, useEffect, useRef, useState } from 'react';

// Pop-out windows (1.3.23): a panel rendered with createPortal into a popup window this page opens,
// so the user can keep it on screen while they use other tabs or apps. The app runs in a sandboxed
// iframe, so the always-on-top Document Picture-in-Picture window is not offered (it needs a
// top-level page); a normal popup is. The popup is about:blank from this page, so it shares this
// page's origin and React tree: the panel keeps updating from the same state, and its fetches still
// go through this page. Styles and the theme (body.dark from host-theme.ts) are copied over.

export interface PopoutState {
  /** Where to portal the panel while it is out. */
  container?: HTMLElement;
  /** Opening was refused (popups blocked by the browser or Cribl). */
  blocked: boolean;
  open: () => void;
  /** Brings the panel back into the app and closes the window. */
  close: () => void;
  /** Brings the window to the front. */
  focus: () => void;
}

function copyStyles(from: Document, to: Document) {
  for (const n of Array.from(from.querySelectorAll('link[rel="stylesheet"], style'))) {
    const c = n.cloneNode(true) as HTMLElement;
    if (c instanceof HTMLLinkElement) c.href = (n as HTMLLinkElement).href; // absolute: about:blank has no base of its own
    to.head.appendChild(c);
  }
}

function mirrorAttributes(from: Element, to: Element) {
  for (const a of Array.from(to.attributes)) if (!from.hasAttribute(a.name)) to.removeAttribute(a.name);
  for (const a of Array.from(from.attributes)) to.setAttribute(a.name, a.value);
}

export function usePopout(name: string, title: string, size = { width: 1240, height: 620 }): PopoutState {
  const [win, setWin] = useState<Window | undefined>();
  const [container, setContainer] = useState<HTMLElement | undefined>();
  const [blocked, setBlocked] = useState(false);
  const winRef = useRef<Window | undefined>(undefined);

  const close = useCallback(() => {
    const w = winRef.current;
    winRef.current = undefined;
    setWin(undefined);
    setContainer(undefined);
    if (w && !w.closed) w.close();
  }, []);

  const open = useCallback(() => {
    if (winRef.current && !winRef.current.closed) {
      winRef.current.focus();
      return;
    }
    let w: Window | null = null;
    try {
      w = window.open('', name, `popup=yes,width=${size.width},height=${size.height}`);
    } catch {
      w = null;
    }
    let doc: Document | undefined;
    try {
      doc = w?.document; // throws if the popup did not keep this page's origin
    } catch {
      doc = undefined;
    }
    if (!w || !doc) {
      w?.close();
      setBlocked(true);
      return;
    }
    setBlocked(false);
    doc.title = title;
    doc.head.replaceChildren();
    doc.body.replaceChildren();
    const meta = doc.createElement('meta');
    meta.setAttribute('charset', 'utf-8');
    doc.head.appendChild(meta);
    copyStyles(document, doc);
    mirrorAttributes(document.documentElement, doc.documentElement);
    mirrorAttributes(document.body, doc.body);
    doc.body.classList.add('popout-body');
    const root = doc.createElement('div');
    root.className = 'popout-root';
    doc.body.appendChild(root);
    winRef.current = w;
    setWin(w);
    setContainer(root);
  }, [name, title, size.width, size.height]);

  // While it is out: follow theme changes, notice when the user closes the window, keep the title.
  useEffect(() => {
    if (!win) return;
    const doc = win.document;
    const obs = new MutationObserver(() => {
      mirrorAttributes(document.documentElement, doc.documentElement);
      mirrorAttributes(document.body, doc.body);
      doc.body.classList.add('popout-body');
    });
    obs.observe(document.documentElement, { attributes: true });
    obs.observe(document.body, { attributes: true });
    const timer = setInterval(() => {
      if (win.closed) close();
    }, 500);
    const onHide = () => setTimeout(() => win.closed && close(), 0);
    win.addEventListener('pagehide', onHide);
    return () => {
      obs.disconnect();
      clearInterval(timer);
      win.removeEventListener('pagehide', onHide);
    };
  }, [win, close]);

  useEffect(() => {
    const w = winRef.current;
    if (w && !w.closed) w.document.title = title;
  }, [win, title]);

  // Leaving the page (or the app) brings it back: the window has nothing to show without it.
  useEffect(() => {
    const onUnload = () => winRef.current?.close();
    window.addEventListener('pagehide', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      winRef.current?.close();
    };
  }, []);

  const focus = useCallback(() => winRef.current?.focus(), []);
  return { container, blocked, open, close, focus };
}
