import React, { useEffect, useMemo, useRef, useState } from 'react';
import { parseFilters, sortArtists, sortTiers, toParams } from '../lib/browse';
import { searchMarketplace } from '../lib/marketplace';
import { buildHash, navigate } from '../lib/router';
import { ArtistCard, CategoryGrid, PortfolioPiece, TierCard, useArtistDetails } from './Cards';
import { AppliedChips, FilterControl, SortControl, priceText } from './CommissionFilters';
import { useToast } from './Toast';
import BackToTop from './BackToTop';

const NO_RESULTS = { artists: [], tiers: [], truncated: false };
const newSeed = () => Math.floor(Math.random() * 2 ** 31);

export default function CommissionsView({ params }) {
  const f = parseFilters(params);
  const { q, categoryId, category, sort, open: openOnly, sensitive } = f;
  // A broken price range (only possible by editing the URL) is ignored and explained.
  const minCents = f.price.error ? undefined : f.price.minCents;
  const maxCents = f.price.error ? undefined : f.price.maxCents;
  const [results, setResults] = useState(null);
  const [error, setError] = useState(null);
  const [seed, setSeed] = useState(newSeed);
  const toast = useToast();
  const resultsRef = useRef(null);

  // Sort and the sensitive toggle only reorder or reveal; they never refetch.
  useEffect(() => {
    let active = true; // ignore responses from a search the user has moved on from
    setResults(null);
    setError(null);
    searchMarketplace({ q, categoryId, openOnly, minPriceCents: minCents, maxPriceCents: maxCents })
      .then((found) => active && setResults(found))
      .catch((err) => {
        if (!active) return;
        setError(err);
        setResults(NO_RESULTS);
        toast.error(err, { title: 'Search didn’t load' });
      });
    return () => {
      active = false;
    };
  }, [q, categoryId, openOnly, minCents, maxCents, toast]);

  useEffect(() => {
    if (categoryId) resultsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [categoryId]);

  /** Writes a filter change to the URL, which drives everything else. */
  const update = (patch) => navigate('commissions', { params: toParams({ ...f, ...patch }) });
  const resetFilters = () => update({ categoryId: '', min: '', max: '', open: false, sensitive: false });

  const found = results || NO_RESULTS;
  // "Latest" needs join dates, which only artist details carry.
  const detailMax = sort === 'latest' ? 48 : 16;
  const details = useArtistDetails([...found.artists.map((a) => a.userId), ...found.tiers.map((t) => t.artistId)], detailMax);
  const owners = useMemo(
    () => ({ ...Object.fromEntries(found.artists.map((a) => [a.userId, a])), ...details }),
    [found.artists, details],
  );
  const artists = useMemo(() => sortArtists(found.artists, sort, { details, seed }), [found.artists, sort, details, seed]);
  const tiers = useMemo(() => sortTiers(found.tiers, sort, { owners, seed }), [found.tiers, sort, owners, seed]);

  const samplesOf = (a) => details[a.userId]?.showcase?.portfolioSamples || [];
  // Up to two pieces per artist, eight in all; mature ones only with the toggle on.
  const pickPieces = (allowSensitive) => artists
    .flatMap((a) => samplesOf(a)
      .filter((s) => allowSensitive || !s.isNsfw)
      .slice(0, 2)
      .map((sample) => ({ sample, artist: a })))
    .slice(0, 8);
  const pieces = pickPieces(sensitive);
  // Only count mature pieces that switching the toggle on would actually reveal here.
  const hiddenSensitive = sensitive ? 0 : pickPieces(true).filter((p) => p.sample.isNsfw).length;

  let heading = 'All commissions';
  if (category && q) heading = `${category.label} matching “${q}”`;
  else if (category) heading = category.label;
  else if (q) heading = `Results for “${q}”`;

  const priced = Boolean(minCents || maxCents);
  const nothing = results && !error && artists.length === 0 && tiers.length === 0;

  return (
    <main className="main-container wide">
      <div>
        <h1 className="h1-display">Commissions</h1>
        <p className="muted">Pick a style to see matching portfolios and tiers.</p>
      </div>
      <CategoryGrid activeId={categoryId} q={q} keep={toParams(f)} />

      <div className="results-head" ref={resultsRef}>
        <h2 className="h2-heading" aria-live="polite">{heading}</h2>
        <div className="results-tools">
          <SortControl
            value={sort}
            onChange={(value) => {
              if (value === 'random') setSeed(newSeed());
              update({ sort: value });
            }}
            onShuffle={() => setSeed(newSeed())}
          />
          <FilterControl
            applied={f}
            onApply={(next) => update(next)}
            onReset={resetFilters}
          />
        </div>
      </div>
      <AppliedChips applied={f} onRemove={update} />

      {f.price.error && (
        <div className="alert alert-warning" role="status">
          The price range in this link isn’t valid ({f.price.error.replace(/\.$/, '').toLowerCase()}), so it was ignored.
          {' '}<button type="button" className="btn btn-tertiary btn-sm" onClick={() => update({ min: '', max: '' })}>Clear price</button>
        </div>
      )}
      {error && <p className="muted">Results couldn’t load this time. Try again in a moment.</p>}
      {!results && <p className="caption">Looking around the tide pools…</p>}
      {nothing && (
        <div className="empty-note">
          {priced
            ? `No artists or tiers priced ${priceText(f.min, f.max).replace(/^Up to/, 'up to')} match. Try widening the price range.`
            : 'Nothing here yet. Try another style or a broader search.'}
        </div>
      )}

      {artists.length > 0 && (
        <section className="stack">
          <h3 className="h3-subheading">Artists</h3>
          <div className="grid-4">
            {artists.map((a) => <ArtistCard key={a.userId} artist={a} detail={details[a.userId]} />)}
          </div>
        </section>
      )}

      {(pieces.length > 0 || hiddenSensitive > 0) && (
        <section className="stack">
          <h3 className="h3-subheading">From their portfolios</h3>
          {hiddenSensitive > 0 && (
            <p className="caption">
              {hiddenSensitive} sensitive {hiddenSensitive === 1 ? 'piece is' : 'pieces are'} hidden.
              {' '}<button type="button" className="link-button" onClick={() => update({ sensitive: true })}>Show sensitive content</button>
            </p>
          )}
          <div className="grid-4">
            {pieces.map(({ sample, artist }, i) => (
              <PortfolioPiece
                key={sample._id || `${artist.userId}-${i}`}
                sample={sample}
                href={buildHash('artist', { id: artist.userId })}
                byline={`by ${artist.displayName}`}
                artist={{ name: artist.displayName, href: buildHash('artist', { id: artist.userId }) }}
              />
            ))}
          </div>
        </section>
      )}

      {tiers.length > 0 && (
        <section className="stack">
          <h3 className="h3-subheading">Commission tiers</h3>
          <div className="grid-4">
            {tiers.map((t) => <TierCard key={t.id} tier={t} owner={details[t.artistId]} />)}
          </div>
        </section>
      )}

      {found.truncated && (
        <p className="caption">There are more matches than we can show at once. Search or filter to narrow them down.</p>
      )}
      <BackToTop />
    </main>
  );
}
