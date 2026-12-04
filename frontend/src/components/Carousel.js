import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Full-width horizontal row of cards. Arrows fade in while the row is hovered
 * (or holds keyboard focus), hide at their end of the track, and scroll by as
 * many whole cards as fit. Touch devices simply swipe. Changing `contentKey`
 * (for example after a shuffle) swaps the cards in place: the row keeps its
 * scroll position and height, so nothing moves under the visitor.
 */
export default function Carousel({ id, title, blurb, action, label, children, empty, contentKey }) {
  const trackRef = useRef(null);
  const kept = useRef({ left: 0, height: 0 });
  const [edges, setEdges] = useState({ start: true, end: true });
  const count = React.Children.count(children);

  const measure = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    kept.current = { left: el.scrollLeft, height: Math.max(kept.current.height, el.offsetHeight) };
    setEdges({ start: el.scrollLeft <= 2, end: el.scrollLeft >= max - 2 });
  }, []);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return undefined;
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const onResize = () => {
      // A new layout: let the row find its natural height again.
      el.style.minHeight = '';
      kept.current.height = 0;
      measure();
    };
    window.addEventListener('resize', onResize);
    const observer = typeof window.ResizeObserver === 'function' ? new window.ResizeObserver(measure) : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', measure);
      window.removeEventListener('resize', onResize);
      observer?.disconnect();
    };
  }, [measure, count]);

  // New contents (a shuffle): before paint, put the row back exactly where it
  // was and keep its height, so the swap happens in place without a jump.
  const firstContent = useRef(true);
  useLayoutEffect(() => {
    const el = trackRef.current;
    if (firstContent.current || !el) {
      firstContent.current = false;
      return;
    }
    const { left, height } = kept.current;
    if (height) el.style.minHeight = `${height}px`;
    const target = Math.min(left, Math.max(0, el.scrollWidth - el.clientWidth));
    if (Math.abs(el.scrollLeft - target) > 1) {
      const behavior = el.style.scrollBehavior;
      el.style.scrollBehavior = 'auto'; // no smooth slide back into place
      el.scrollLeft = target;
      el.style.scrollBehavior = behavior;
    }
    measure();
  }, [contentKey, measure]);

  function step(direction) {
    const el = trackRef.current;
    if (!el) return;
    const card = el.querySelector(':scope > li');
    const gap = parseFloat(getComputedStyle(el).columnGap || getComputedStyle(el).gap) || 16;
    const cardWidth = card ? card.getBoundingClientRect().width + gap : 260;
    // Whole cards per view, keeping one card of overlap for context.
    const perView = Math.max(1, Math.floor((el.clientWidth + gap) / cardWidth) - 1);
    el.scrollBy({ left: direction * perView * cardWidth, behavior: 'smooth' });
  }

  return (
    <section className="carousel" aria-labelledby={id}>
      <div className="carousel-head">
        <div>
          <h2 id={id} className="h2-heading">{title}</h2>
          {blurb && <p className="caption">{blurb}</p>}
        </div>
        {action}
      </div>
      {empty || (
        <div className="carousel-frame">
          <button
            type="button"
            className="carousel-arrow prev"
            aria-label={`Scroll ${label || title} left`}
            disabled={edges.start}
            onClick={() => step(-1)}
          >
            ‹
          </button>
          <ol ref={trackRef} className="carousel-track">{children}</ol>
          <button
            type="button"
            className="carousel-arrow next"
            aria-label={`Scroll ${label || title} right`}
            disabled={edges.end}
            onClick={() => step(1)}
          >
            ›
          </button>
        </div>
      )}
    </section>
  );
}
