import React, { useEffect, useState } from 'react';
import { artistsApi, formatCents, ordersApi } from '../api/client';
import { canBuy } from '../lib/identity';
import { buildHash, navigate } from '../lib/router';
import { Avatar } from './Art';
import { PortfolioPiece, SocialLinks } from './Cards';
import { LIMITS, clampText } from '../lib/limits';
import CharCount from './CharCount';
import ErrorBanner from './ErrorBanner';
import { useToast } from './Toast';
import { isAtCommissionLimit, isOpenForCommissions } from '../lib/availability';

export default function ArtistDetailView({ artistId, tierId, currentUser, onRequireAuth }) {
  const [artist, setArtist] = useState(null);
  const [error, setError] = useState(null); // loading the artist; shown inline
  const toast = useToast();
  const [brief, setBrief] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let active = true;
    setArtist(null);
    setError(null);
    artistsApi
      .getById(artistId)
      .then((res) => active && setArtist(res))
      .catch((err) => active && setError(err));
    return () => {
      active = false;
    };
  }, [artistId]);

  const tier = artist?.tiers.find((t) => t.id === tierId) || null;
  const isSelf = currentUser?.id === artistId;

  useEffect(() => {
    if (tier) document.getElementById('order-brief')?.scrollIntoView?.({ block: 'center' });
  }, [tier]);

  async function submitOrder(e) {
    e.preventDefault();
    setSubmitting(true);
    try {
      const order = await ordersApi.create({ tierId: tier.id, briefSummary: brief.trim() });
      toast.success('Pay the 50% deposit whenever you are ready to start.', { title: 'Commission requested!' });
      navigate('orders', { id: order.id });
    } catch (err) {
      toast.error(err, { title: 'Your request wasn’t sent' });
      setSubmitting(false);
    }
  }

  function chooseTier(id) {
    if (currentUser) navigate('artist', { id: artistId, params: { tier: id } });
    else onRequireAuth(buildHash('artist', { id: artistId, params: { tier: id } }));
  }

  let blocked = null;
  if (isSelf) blocked = 'This is your own page.';
  else if (artist && isAtCommissionLimit(artist)) blocked = 'This artist has reached their limit of open commissions. They reopen automatically when one finishes.';
  else if (artist && !isOpenForCommissions(artist)) blocked = 'Commissions are closed right now.';
  else if (currentUser && !canBuy(currentUser)) {
    blocked = currentUser.role === 'ARTIST'
      ? 'This account is seller-only, so it can’t place orders. You can turn seller-only off in Settings.'
      : 'Admin accounts can’t place orders.';
  }

  if (!artist) {
    return (
      <main className="main-container">
        <a className="back-link" href={buildHash('commissions')}>Back to commissions</a>
        {error ? <ErrorBanner error={error} /> : <p className="caption">Opening portfolio…</p>}
      </main>
    );
  }

  const showcase = artist.showcase;
  const samples = showcase?.portfolioSamples || [];
  const deposit = tier ? Math.floor(tier.basePriceCents / 2) : 0;

  return (
    <main className="main-container">
      <a className="back-link" href={buildHash('commissions')}>Back to commissions</a>
      <section className="profile-card">
        <Avatar name={artist.username} size={96} />
        <div className="stack">
          <div>
            <h1 className="h1-display">{artist.displayName}</h1>
            <span className="muted">@{artist.username}</span>
          </div>
          <div className="row">
            <span className={`chip ${isOpenForCommissions(artist) ? 'chip-success' : 'chip-gold'}`}>
              {isOpenForCommissions(artist) ? 'Open for commissions' : isAtCommissionLimit(artist) ? 'Full right now' : 'Closed right now'}
            </span>
            <span className="caption">{artist.completedOrdersCount} completed</span>
          </div>
          {artist.bio && <p className="prose">{artist.bio}</p>}
          <SocialLinks links={showcase?.socialLinks} />
          <div className="row">
            {(showcase?.mediums || []).map((m) => <span key={`m-${m}`} className="chip chip-violet">{m}</span>)}
            {(showcase?.tags || []).map((t) => <span key={`t-${t}`} className="chip chip-peach">{t}</span>)}
          </div>
        </div>
      </section>

      <section className="stack">
        <h2 className="h2-heading">Portfolio</h2>
        {samples.length === 0 && <div className="empty-note">No pieces shared yet.</div>}
        <div className="grid-4">
          {samples.map((s, i) => <PortfolioPiece key={s._id || i} sample={s} />)}
        </div>
      </section>

      <section className="stack">
        <h2 className="h2-heading">Commission tiers</h2>
        {blocked && <div className="alert alert-info">{blocked}</div>}
        {artist.tiers.length === 0 && <div className="empty-note">No tiers published yet.</div>}
        <div className="grid-2">
          {artist.tiers.map((t) => (
            <article key={t.id} className={`surface-panel ${t.id === tier?.id ? 'selected' : ''}`}>
              <div className="row-between">
                <h3 className="h3-subheading">{t.title}</h3>
                <span className="vgen-price">{formatCents(t.basePriceCents)}</span>
              </div>
              <p className="prose">{t.description}</p>
              <p className="caption">
                {t.mediumSummary}. About {t.estimatedTurnaroundDays} days, updates every{' '}
                {t.updateIntervalDays}, {t.maxRevisions} revisions.
              </p>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={Boolean(blocked)}
                onClick={() => chooseTier(t.id)}
              >
                Commission this
              </button>
            </article>
          ))}
        </div>
        {tier && currentUser && !blocked && (
          <form className="surface-panel selected" onSubmit={submitOrder}>
            <h3 className="h3-subheading">Request {tier.title}</h3>
            <p className="muted">
              Pay {formatCents(deposit)} to start and {formatCents(tier.basePriceCents - deposit)} when
              it is finished. The final file unlocks after the second payment.
            </p>
            <div className="field">
              <label htmlFor="order-brief">Tell {artist.displayName} about your idea</label>
              <textarea
                id="order-brief"
                className="textarea fixed rows-4"
                rows={4}
                required
                minLength={10}
                maxLength={LIMITS.orderBrief}
                aria-describedby="order-brief-count"
                value={brief}
                onChange={(e) => setBrief((prev) => clampText(prev, e.target.value, LIMITS.orderBrief))}
                placeholder="Character, pose, mood, and any reference links"
              />
              <div className="field-foot">
                <span className="caption">At least 10 characters.</span>
                <CharCount id="order-brief-count" fieldId="order-brief" count={brief.length} max={LIMITS.orderBrief} />
              </div>
            </div>
            <div className="row">
              <button className="btn btn-primary" type="submit" disabled={submitting || brief.trim().length < 10}>
                {submitting ? 'Creating order…' : 'Create order'}
              </button>
              <a className="btn btn-tertiary" href={buildHash('artist', { id: artistId })}>Not now</a>
            </div>
          </form>
        )}
      </section>
    </main>
  );
}
