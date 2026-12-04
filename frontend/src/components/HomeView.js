import React, { useEffect, useMemo, useState } from 'react';
import { artistsApi } from '../api/client';
import { CATEGORIES, shuffled } from '../lib/marketplace';
import { buildHash } from '../lib/router';
import { CategoryIcon } from './Art';
import CrabParade from './CrabParade';
import { DiscoveryCard, useArtistDetails } from './Cards';
import Carousel from './Carousel';
import ErrorBanner from './ErrorBanner';
import { SearchForm } from './Header';
import { isOpenForCommissions } from '../lib/availability';
import BackToTop from './BackToTop';

// One page of artists feeds every row; the API's maximum page size.
const POOL_LIMIT = 100;
// Each carousel shows at most this many artists.
const ROW_MAX = 20;
// GET /api/artists has no "newest" sort and its items carry no join date, so the
// Latest row reads `createdAt` from artist details (cached) for likely-new shops:
// the ones with the fewest completed orders.
const LATEST_CANDIDATES = ROW_MAX;
const FEATURED_CATEGORY_IDS = ['illustrations', '2d-avatars', 'vtuber-models', 'emotes-badges', 'character-design', 'pixel-art'];

const byMostCommissioned = (a, b) => (Number(isOpenForCommissions(b)) - Number(isOpenForCommissions(a)))
  || (b.completedOrdersCount - a.completedOrdersCount)
  || a.displayName.localeCompare(b.displayName);

const RANK_TONES = { 1: 'gold', 2: 'silver', 3: 'bronze' };

/** A shuffled row, preferring artists not already featured when there are enough. */
function pickRandom(pool, featured) {
  if (!pool) return [];
  const featuredIds = new Set(featured.map((a) => a.userId));
  const rest = pool.filter((a) => !featuredIds.has(a.userId));
  return shuffled(rest.length >= ROW_MAX ? rest : pool).slice(0, ROW_MAX);
}

function CategoryStrip() {
  const featured = FEATURED_CATEGORY_IDS.map((id) => CATEGORIES.find((c) => c.id === id)).filter(Boolean);
  return (
    <div className="category-strip">
      <ul className="home-cats" aria-label="Featured categories">
        {featured.map((c) => (
          <li key={c.id}>
            <a
              className="home-cat"
              href={buildHash('commissions', { params: { category: c.id } })}
              style={{ background: `linear-gradient(140deg, ${c.from}, ${c.to})` }}
            >
              <CategoryIcon name={c.icon} />
              <span>{c.label}</span>
            </a>
          </li>
        ))}
      </ul>
      <a className="btn btn-secondary all-categories" href={buildHash('commissions')}>
        All categories
      </a>
    </div>
  );
}

const shortBio = (bio) => (bio ? bio.slice(0, 90) + (bio.length > 90 ? '…' : '') : '');

export default function HomeView() {
  const [pool, setPool] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    artistsApi
      .list({ limit: POOL_LIMIT })
      .then((res) => active && setPool(res.items || []))
      .catch((err) => active && setError(err));
    return () => {
      active = false;
    };
  }, []);

  // A fresh random pick on every load (the pool arrives once per mount); open shops first.
  const featured = useMemo(() => {
    if (!pool) return [];
    const open = shuffled(pool.filter((a) => isOpenForCommissions(a)));
    const closed = shuffled(pool.filter((a) => !isOpenForCommissions(a)));
    return [...open, ...closed].slice(0, ROW_MAX);
  }, [pool]);

  const trending = useMemo(() => (pool ? [...pool].sort(byMostCommissioned).slice(0, ROW_MAX) : []), [pool]);

  const [randomPicks, setRandomPicks] = useState([]);
  const [shuffles, setShuffles] = useState(0); // each Shuffle swaps the cards in place
  useEffect(() => setRandomPicks(pickRandom(pool, featured)), [pool, featured]);

  const latestCandidates = useMemo(() => (pool
    ? [...pool].sort((a, b) => a.completedOrdersCount - b.completedOrdersCount).slice(0, LATEST_CANDIDATES)
    : []), [pool]);
  const latestDetails = useArtistDetails(latestCandidates.map((a) => a.userId), LATEST_CANDIDATES);
  const latest = latestCandidates
    .filter((a) => latestDetails[a.userId]?.createdAt)
    .sort((a, b) => Date.parse(latestDetails[b.userId].createdAt) - Date.parse(latestDetails[a.userId].createdAt))
    .slice(0, ROW_MAX);
  const latestLoading = latestCandidates.length > 0 && Object.keys(latestDetails).length === 0;

  const viewAll = <a className="btn btn-tertiary btn-sm" href={buildHash('commissions')}>View all</a>;
  const status = (() => {
    if (error) return <ErrorBanner error={error} />;
    if (!pool) return <p className="caption">Finding artists…</p>;
    if (pool.length === 0) {
      return <div className="empty-note">No artists here yet. Open your own shop from your profile and be the first!</div>;
    }
    return null;
  })();

  return (
    <main>
      <section className="hero-banner">
        <div className="hero-inner">
          <div className="hero-copy">
            <h1 className="hero-title">By artists, for artists</h1>
            <p className="hero-subtitle">
              Artists united by the power of crabs. CrabInk is a cozy marketplace where independent
              and freelance artists show their work and take custom commissions. Follow each piece
              sketch by sketch, then unlock the final files safely.
            </p>
            <SearchForm
              inputId="hero-search"
              className="hero-search-pill"
              placeholder="Try watercolor, chibi, or an artist's name"
              label="Search artists, styles, and tiers"
            />
          </div>
          <CrabParade />
        </div>
      </section>

      <section className="section-band section-band-tight home-cats-band">
        <div className="wide-container">
          <h2 className="h3-subheading">What would you love made?</h2>
          <CategoryStrip />
        </div>
      </section>

      <div className="discovery-wide">
        {status ? (
          <section className="carousel" aria-labelledby="row-featured">
            <div className="carousel-head"><h2 id="row-featured" className="h2-heading">Featured artists</h2></div>
            {status}
          </section>
        ) : (
          <>
            <Carousel
              id="row-featured"
              title="Featured artists"
              blurb="A fresh handful every time you visit."
              action={<a className="btn btn-tertiary btn-sm" href={buildHash('commissions')}>See everyone</a>}
            >
              {featured.map((a) => <DiscoveryCard key={a.userId} artist={a} info={shortBio(a.bio)} />)}
            </Carousel>

            <Carousel
              id="row-trending"
              title="Most commissioned"
              blurb="Open shops with the most finished commissions."
              action={viewAll}
            >
              {trending.map((a, i) => (
                <DiscoveryCard
                  key={a.userId}
                  artist={a}
                  pill={{ label: `#${i + 1}`, tone: RANK_TONES[i + 1] || 'rank' }}
                  // The rank pill and the footer's completed count already tell the story.
                  info={shortBio(a.bio)}
                />
              ))}
            </Carousel>

            <Carousel
              id="row-latest"
              title="Latest artists"
              blurb="Shops that opened most recently."
              action={viewAll}
              empty={latest.length === 0
                ? <p className="caption">{latestLoading ? 'Checking who just joined…' : 'No join dates to show right now.'}</p>
                : null}
            >
              {latest.map((a) => (
                <DiscoveryCard
                  key={a.userId}
                  artist={a}
                  detail={latestDetails[a.userId]}
                  pill={{ label: 'New', tone: 'badge' }}
                  info={`Joined ${new Date(latestDetails[a.userId].createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`}
                />
              ))}
            </Carousel>

            <Carousel
              id="row-random"
              contentKey={shuffles}
              title="Random picks"
              blurb="Someone new to discover. Shuffle for more."
              action={(
                <button
                  type="button"
                  className="btn btn-tertiary btn-sm"
                  onClick={() => {
                    setRandomPicks(pickRandom(pool, featured));
                    setShuffles((n) => n + 1);
                  }}
                >
                  Shuffle
                </button>
              )}
            >
              {randomPicks.map((a) => (
                <DiscoveryCard key={a.userId} artist={a} pill={{ label: 'Pick', tone: 'badge' }} info={shortBio(a.bio)} />
              ))}
            </Carousel>
          </>
        )}
      </div>
      <BackToTop />
    </main>
  );
}
