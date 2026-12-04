import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { safeImageSrc } from '../lib/url';
import { Artwork } from './Art';

// Full-view image modal. One instance lives at the app root (LightboxProvider), so
// it sits above every drawer and dialog. Any picture can open it through
// useLightbox() or the <ZoomableImage> button below.

const LightboxContext = createContext(null);

/** open({ src, alt, title, caption }); a no-op outside the provider. */
export function useLightbox() {
  return useContext(LightboxContext) || (() => {});
}

export function LightboxProvider({ children }) {
  const [item, setItem] = useState(null);
  const open = useCallback((next) => {
    const src = safeImageSrc(next?.src || '');
    if (!src) return;
    setItem({ ...next, src, opener: document.activeElement });
  }, []);
  const close = useCallback(() => setItem(null), []);
  return (
    <LightboxContext.Provider value={open}>
      {children}
      {item && <Lightbox item={item} onClose={close} />}
    </LightboxContext.Provider>
  );
}

function Lightbox({ item, onClose }) {
  const closeRef = useRef(null);
  const [broken, setBroken] = useState(false);
  const name = item.title || item.alt || 'Picture';

  useEffect(() => {
    const { opener } = item;
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    // Capture on window runs before any drawer, dialog or React handler: Escape
    // closes only the lightbox, and Tab cannot wander to the page behind it.
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = overflow;
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, [item, onClose]);

  return createPortal(
    <div
      className="lightbox-root"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose(); // the backdrop, not the picture
      }}
    >
      <figure className="lightbox" role="dialog" aria-modal="true" aria-label={`${name}, full view`}>
        <button ref={closeRef} type="button" className="lightbox-close" aria-label="Close full view" onClick={onClose}>
          ×
        </button>
        {broken ? (
          <p className="lightbox-broken">This picture couldn’t be loaded.</p>
        ) : (
          <img
            className="lightbox-img"
            src={item.src}
            alt={item.alt || item.title || ''}
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        )}
        {(item.title || item.caption) && (
          <figcaption>
            {item.title && <strong>{item.title}</strong>}
            {item.caption && <span className="caption">{item.caption}</span>}
          </figcaption>
        )}
      </figure>
    </div>,
    document.body,
  );
}

/**
 * A picture that opens full size in the lightbox. Unsafe or missing sources fall
 * back to the plain placeholder and are not clickable.
 */
export function ZoomableImage({ src, alt = '', title, caption, className = '' }) {
  const open = useLightbox();
  const safe = safeImageSrc(src || '');
  if (!safe) return <Artwork src={src} alt={alt} />;
  const name = alt || title || 'picture';
  return (
    <button
      type="button"
      className={`zoomable ${className}`.trim()}
      aria-label={`View ${name} full size`}
      onClick={() => open({ src: safe, alt, title, caption })}
    >
      <Artwork src={safe} alt={alt} />
      <span className="zoom-hint" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="m15.5 15.5 5 5M10.5 7.5v6M7.5 10.5h6" />
        </svg>
      </span>
    </button>
  );
}
