import React, { useEffect, useState } from 'react';
import { canAnimate } from '../lib/usePresence';

/** How far down (px) the page has to be before the button shows. */
export const BACK_TO_TOP_AFTER = 600;

/**
 * A round "Back to top" button pinned bottom-left (toasts and the crab alert
 * live bottom-right). It is always rendered and only fades in/out, so showing
 * it never moves anything; while hidden it is inert and out of the tab order.
 * Scrolls smoothly unless the user prefers reduced motion.
 */
export default function BackToTop({ threshold = BACK_TO_TOP_AFTER }) {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    let frame = 0;
    const check = () => {
      frame = 0;
      setShown(window.scrollY > threshold);
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(check);
    };
    check();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [threshold]);

  function toTop() {
    window.scrollTo({ top: 0, left: 0, behavior: canAnimate() ? 'smooth' : 'auto' });
    // Keyboard users land at the top too, without a second jump.
    document.querySelector('.brand')?.focus({ preventScroll: true });
  }

  return (
    <button
      type="button"
      className={`back-to-top ${shown ? 'is-shown' : ''}`.trim()}
      aria-label="Back to top"
      title="Back to top"
      onClick={toTop}
      aria-hidden={shown ? undefined : true}
      tabIndex={shown ? undefined : -1}
      inert={shown ? undefined : true}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" />
      </svg>
    </button>
  );
}
