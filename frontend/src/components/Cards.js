import React, { useEffect, useMemo, useRef, useState } from 'react';
import { formatCents } from '../api/client';
import { CATEGORIES, coverOf, getArtist, getArtists, previewImages } from '../lib/marketplace';
import { buildHash } from '../lib/router';
import { safeHttpUrl } from '../lib/url';
import { Artwork, Avatar, CategoryIcon, Crab } from './Art';
import { ZoomableImage } from './Lightbox';
import { isOpenForCommissions } from '../lib/availability';

/** Loads (cached) artist details for the given ids. */
export function useArtistDetails(ids, max = 16) {
  const [details, setDetails] = useState({});
  const key = [...new Set(ids)].slice(0, max).join(',');
  useEffect(() => {
    let active = true;
    if (key) {
      getArtists(key.split(','), max).then((found) => {
        if (active) setDetails(found);
      });
    }
    return () => {
      active = false;
    };
  }, [key, max]);
  return details;
}

/** `keep` carries the page's other URL params (search, sort, filters) into each tile link. */
export function CategoryGrid({ activeId = '', q = '', keep = {} }) {
  return (
    <div className="category-grid">
      {CATEGORIES.map((c) => (
        <a
          key={c.id}
          className={`category-card ${activeId === c.id ? 'active' : ''}`}
          aria-current={activeId === c.id ? 'true' : undefined}
          style={{ background: `linear-gradient(140deg, ${c.from}, ${c.to})` }}
          href={buildHash('commissions', { params: { ...keep, q, category: activeId === c.id ? '' : c.id } })}
        >
          <span>{c.label}</span>
          <CategoryIcon name={c.icon} />
        </a>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Portfolio previews on artist cards
// ---------------------------------------------------------------------------
const SLIDE_MS = 1300;

/**
 * Details for one card, loaded only once the card is near the screen (cards in
 * long lists or off-screen shelves cost no request until they are needed).
 * `given` (already-fetched details from the page) skips loading entirely.
 */
export function useCardDetail(artistId, given) {
  const ref = useRef(null);
  const [loaded, setLoaded] = useState(null);
  useEffect(() => {
    if (given || !artistId) return undefined;
    let cancelled = false;
    const load = () => getArtist(artistId).then((d) => !cancelled && setLoaded(d)).catch(() => {});
    const el = ref.current;
    if (!el || typeof window.IntersectionObserver !== 'function') {
      load();
      return () => {
        cancelled = true;
      };
    }
    const observer = new window.IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        observer.disconnect();
        load();
      }
    }, { rootMargin: '200px' });
    observer.observe(el);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [artistId, given]);
  return [ref, given || loaded];
}

/** Hover / keyboard-focus state for a card; the slideshow plays while it is true. */
export function useActive() {
  const [active, setActive] = useState(false);
  return [active, {
    onMouseEnter: () => setActive(true),
    onMouseLeave: () => setActive(false),
    onFocus: () => setActive(true),
    onBlur: () => setActive(false),
  }];
}

/**
 * Cover image that crossfades through up to MAX_PREVIEW_IMAGES pieces while
 * `active`, looping, and snaps back to the cover when it stops. Extra pieces are
 * only downloaded once someone hovers, and the slideshow waits for an image to
 * load (skipping broken ones) before showing it.
 */
export function ArtPreview({ images, active, alt }) {
  // `prev` stays fully visible underneath while `index` fades in on top.
  const [{ i: index, prev }, setSlide] = useState({ i: 0, prev: null });
  const [armed, setArmed] = useState(false);
  const [, setVersion] = useState(0); // re-render when an image loads or breaks
  const status = useRef({});
  const count = images.length;
  const key = images.map((i) => i.src).join('|');

  useEffect(() => {
    status.current = {};
    setSlide({ i: 0, prev: null });
  }, [key]);

  useEffect(() => {
    if (active && count > 1) setArmed(true);
  }, [active, count]);

  useEffect(() => {
    if (!active || count < 2) {
      setSlide({ i: 0, prev: null });
      return undefined;
    }
    const timer = setInterval(() => {
      setSlide((slide) => {
        for (let step = 1; step <= count; step += 1) {
          const next = (slide.i + step) % count;
          if (status.current[images[next].src] === 'ok') return next === slide.i ? slide : { i: next, prev: slide.i };
        }
        return slide;
      });
    }, SLIDE_MS);
    return () => clearInterval(timer);
    // `key` stands in for `images` (a new array on every parent render).
  }, [active, count, key]); // eslint-disable-line react-hooks/exhaustive-deps

  const mark = (src, value) => {
    status.current[src] = value;
    setVersion((v) => v + 1);
  };
  const playing = active && count > 1;
  // The crab placeholder only shows until a real image has loaded.
  const anyLoaded = images.some((img) => status.current[img.src] === 'ok');

  return (
    <div className={`art-preview ${playing ? 'playing' : ''}`}>
      {!anyLoaded && (
        <span className="art-fallback">
          <Crab shell="#FFF6E9" size={72} />
        </span>
      )}
      {images.map((img, i) => ((i === 0 || armed) && status.current[img.src] !== 'bad' ? (
        <img
          key={img.src}
          src={img.src}
          alt={i === 0 ? alt : ''}
          aria-hidden={i === 0 ? undefined : 'true'}
          loading={i === 0 ? 'lazy' : 'eager'}
          referrerPolicy="no-referrer"
          className={i === index ? 'shown' : (i === prev ? 'was' : '')}
          onLoad={() => mark(img.src, 'ok')}
          onError={() => mark(img.src, 'bad')}
        />
      ) : null))}
      {playing && (
        <span className="art-preview-meta" aria-hidden="true">
          <span className="art-dots">
            {images.map((img, i) => <span key={img.src} className={i === index ? 'on' : ''} />)}
          </span>
          <span className="art-count">{index + 1} / {count}</span>
        </span>
      )}
    </div>
  );
}

export function ArtistCard({ artist, detail: given }) {
  const [ref, detail] = useCardDetail(artist.userId, given);
  const [active, handlers] = useActive();
  const images = useMemo(() => previewImages(detail), [detail]);
  return (
    <a ref={ref} className="vgen-card" href={buildHash('artist', { id: artist.userId })} {...handlers}>
      <div className="vgen-card-media">
        <ArtPreview images={images} active={active} alt={`Artwork by ${artist.displayName}`} />
        <span className={`vgen-card-badge ${isOpenForCommissions(artist) ? '' : 'closed'}`}>
          {isOpenForCommissions(artist) ? 'Open' : 'Closed'}
        </span>
      </div>
      <div className="vgen-card-body">
        <div className="vgen-card-title">{artist.displayName}</div>
        <span className="vgen-card-handle">@{artist.username}</span>
        <p className="caption clamp-2">{artist.bio || 'Independent CrabInk artist'}</p>
        <div className="vgen-card-footer">
          <span className="caption">{artist.completedOrdersCount} completed</span>
          <span className="vgen-price">
            {artist.startingPriceCents !== null && artist.startingPriceCents !== undefined
              ? `From ${formatCents(artist.startingPriceCents)}`
              : 'View portfolio'}
          </span>
        </div>
      </div>
    </a>
  );
}

export function priceLabel(artist) {
  return artist.startingPriceCents !== null && artist.startingPriceCents !== undefined
    ? `From ${formatCents(artist.startingPriceCents)}`
    : 'See tiers';
}

/**
 * The one card used by every Home carousel: artwork preview (hover slideshow),
 * optional rank/badge pill, Open status, avatar, name, @username, one info line,
 * completed count and starting price. Fixed width, so rows never squish it.
 * `pill` is { label, tone } where tone is 'gold' | 'silver' | 'bronze' | 'rank' | 'badge'.
 */
export function DiscoveryCard({ artist, detail: given, pill, info }) {
  const [ref, detail] = useCardDetail(artist.userId, given);
  const [active, handlers] = useActive();
  const images = useMemo(() => previewImages(detail), [detail]);
  const done = artist.completedOrdersCount;
  return (
    <li className="disc-item">
      <a ref={ref} className="disc-card" href={buildHash('artist', { id: artist.userId })} {...handlers}>
        <span className="disc-media">
          <ArtPreview images={images} active={active} alt={`Artwork by ${artist.displayName}`} />
          {pill && <span className={`disc-pill ${pill.tone || 'badge'}`}>{pill.label}</span>}
          <span className={`disc-status ${isOpenForCommissions(artist) ? '' : 'closed'}`}>
            {isOpenForCommissions(artist) ? 'Open' : 'Closed'}
          </span>
        </span>
        <span className="disc-body">
          <Avatar name={artist.username} size={52} />
          <strong className="disc-name">{artist.displayName}</strong>
          <span className="disc-handle">@{artist.username}</span>
          <span className="disc-info">{info || artist.bio || 'Independent CrabInk artist'}</span>
          <span className="disc-foot">
            <span className="caption">{done > 0 ? `${done} completed` : 'New shop'}</span>
            <span className="vgen-price">{priceLabel(artist)}</span>
          </span>
        </span>
      </a>
    </li>
  );
}

export function TierCard({ tier, owner }) {
  return (
    <a
      className="vgen-card"
      href={buildHash('artist', { id: tier.artistId, params: { tier: tier.id } })}
    >
      <div className="vgen-card-media">
        <Artwork src={coverOf(owner)} alt={owner ? `Artwork by ${owner.displayName}` : ''} />
      </div>
      <div className="vgen-card-body">
        <div className="vgen-card-title">{tier.title}</div>
        <span className="vgen-card-handle">{owner ? `@${owner.username}` : tier.mediumSummary}</span>
        <div className="vgen-card-footer">
          <span className="caption">About {tier.estimatedTurnaroundDays} days</span>
          <span className="vgen-price">{formatCents(tier.basePriceCents)}</span>
        </div>
      </div>
    </a>
  );
}

/**
 * Portfolio piece; mature pieces stay covered until the viewer reveals them.
 * `artist` ({ name, href }) adds a "by <name>" line linking to their page.
 */
export function PortfolioPiece({ sample, href, byline, artist }) {
  const [revealed, setRevealed] = useState(!sample.isNsfw);
  return (
    <figure className="portfolio-piece">
      <div className="showcase-card-img">
        {revealed ? (
          <ZoomableImage src={sample.imageUrl} alt={sample.title} title={sample.title} caption={byline || sample.medium} />
        ) : (
          <button type="button" className="mature-cover" onClick={() => setRevealed(true)}>
            Mature piece. Show it
          </button>
        )}
      </div>
      <figcaption>
        <strong>{href ? <a href={href}>{sample.title}</a> : sample.title}</strong>
        {artist ? (
          <span className="caption">by <a className="party-link" href={artist.href}>{artist.name}</a></span>
        ) : (
          <span className="caption">{byline || sample.medium}</span>
        )}
      </figcaption>
    </figure>
  );
}

export function SocialLinks({ links }) {
  const safe = (links || []).filter((l) => safeHttpUrl(l.url));
  if (safe.length === 0) return null;
  return (
    <div className="row">
      {safe.map((l) => (
        <a
          key={`${l.platform}-${l.url}`}
          className="chip chip-violet"
          href={safeHttpUrl(l.url)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {l.platform}
        </a>
      ))}
    </div>
  );
}
