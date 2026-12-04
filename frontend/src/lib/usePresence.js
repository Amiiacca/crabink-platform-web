import { useEffect, useState } from 'react';

/** How long a closing menu or popover stays on screen to fade out (matches index.css pop-out). */
export const EXIT_MS = 140;

/**
 * Exit animations need motion allowed and a browser that can say so. Without
 * matchMedia (or with prefers-reduced-motion: reduce) things close at once.
 */
export function canAnimate() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Keeps a conditionally rendered menu or popover mounted for EXIT_MS after it
 * closes, so CSS can play its exit animation. While `closing`, the element
 * should be inert and aria-hidden: for keyboard and screen-reader users it has
 * already gone; only the fade remains.
 *
 * @returns {{ mounted: boolean, closing: boolean }}
 */
export function usePresence(open, ms = EXIT_MS) {
  const [lingering, setLingering] = useState(false);
  const animate = canAnimate();

  useEffect(() => {
    if (open) {
      setLingering(true);
      return undefined;
    }
    if (!animate) {
      setLingering(false);
      return undefined;
    }
    const timer = setTimeout(() => setLingering(false), ms);
    return () => clearTimeout(timer);
  }, [open, animate, ms]);

  const closing = !open && lingering && animate;
  return { mounted: open || closing, closing };
}
