import React, { useEffect, useState } from 'react';
import { artistsApi, formatCents, ordersApi } from '../api/client';
import { canBuy, canSell } from '../lib/identity';
import { forgetArtist } from '../lib/marketplace';
import { statusChip, statusLabel } from '../lib/orders';
import { buildHash } from '../lib/router';
import { Avatar } from './Art';
import { PortfolioPiece, SocialLinks, useArtistDetails } from './Cards';
import { ZoomableImage } from './Lightbox';
import ErrorBanner from './ErrorBanner';
import { useToast } from './Toast';
import { loadDeviceDrafts, saveDeviceDrafts } from '../lib/images';
import { LIMITS, clampText, overLimitMessage } from '../lib/limits';
import CharCount from './CharCount';
import PortfolioEditor, { bodyTooLarge, draftFromShowcase, showcaseFromDraft } from './PortfolioEditor';
import { TierManager } from './Tiers';

function OrderList({ role, emptyText }) {
  const [page, setPage] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    ordersApi
      .list({ role, limit: 20 })
      .then((res) => active && setPage(res))
      .catch((err) => active && setError(err));
    return () => {
      active = false;
    };
  }, [role]);

  const items = page?.items || [];
  const artists = useArtistDetails(role === 'client' ? items.map((o) => o.artistId) : [], 20);

  if (error) return <ErrorBanner error={error} />;
  if (!page) return <p className="caption">Loading…</p>;
  if (items.length === 0) return <p className="muted">{emptyText}</p>;
  return (
    <>
      <ul className="order-list">
        {items.map((o) => {
          const artist = artists[o.artistId];
          return (
            <li key={o.id}>
              <span className="stack tight">
                <a className="order-brief" href={buildHash('orders', { id: o.id })}>{o.briefSummary}</a>
                <span className="caption">
                  {artist && <>by <a className="party-link" href={buildHash('artist', { id: o.artistId })}>{artist.displayName}</a>, </>}
                  {new Date(o.createdAt).toLocaleDateString()}
                </span>
              </span>
              <span className={`chip ${statusChip(o.status)}`}>{statusLabel(o.status)}</span>
              <strong>{formatCents(o.agreedPriceCents)}</strong>
            </li>
          );
        })}
      </ul>
      {page.pagination.totalItems > items.length && (
        <a className="btn btn-tertiary btn-sm" href={buildHash('orders')}>
          See all {page.pagination.totalItems} in My Orders
        </a>
      )}
    </>
  );
}

/** Collapsible section that only loads its content once opened. */
function Collapsible({ title, startOpen = false, children }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <details className="collapsible" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      {open && <div className="collapsible-body">{children}</div>}
    </details>
  );
}

function PortfolioSection({ userId, showcase, artistBio = '', onProfileChanged }) {
  const [draft, setDraft] = useState(null);
  const [bio, setBio] = useState(artistBio);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const samples = showcase?.portfolioSamples || [];
  // Pieces an older version kept only in this browser; editing publishes them.
  const [deviceDrafts, setDeviceDrafts] = useState(() => loadDeviceDrafts(userId));

  async function save(e) {
    e.preventDefault();
    const bioChanged = bio !== artistBio;
    const bioProblem = bioChanged ? overLimitMessage('“About you and your art”', bio, LIMITS.artistBio) : '';
    if (bioProblem) {
      toast.error(bioProblem, { title: 'Too long to save' });
      return;
    }
    const body = { ...(bioChanged ? { bio: bio.trim() } : {}), showcase: showcaseFromDraft(draft) };
    const tooLarge = bodyTooLarge(body);
    if (tooLarge) {
      toast.error(`Your portfolio is ${tooLarge} MB, over the 4 MB limit. Remove or replace a few uploaded pieces, or use web addresses for some.`, { title: 'Too large to save' });
      return;
    }
    setBusy(true);
    try {
      await artistsApi.updateProfile(userId, body);
      saveDeviceDrafts(userId, []); // any older device-only drafts are published now
      setDeviceDrafts([]);
      forgetArtist(userId);
      await onProfileChanged();
      setDraft(null);
      toast.success('Your portfolio is up to date.', { title: 'Portfolio saved' });
    } catch (err) {
      toast.error(err, { title: 'Your portfolio wasn’t saved' });
    } finally {
      setBusy(false);
    }
  }

  if (draft) {
    return (
      <form className="surface-panel" onSubmit={save}>
        <div className="field">
          <label htmlFor="pf-bio">About you and your art</label>
          <textarea
            id="pf-bio"
            className="textarea fixed rows-6"
            rows={6}
            maxLength={LIMITS.artistBio}
            aria-describedby="pf-bio-count"
            value={bio}
            onChange={(e) => setBio((prev) => clampText(prev, e.target.value, LIMITS.artistBio))}
          />
          <div className="field-foot">
            <span className="caption">Shown on your public artist page.</span>
            <CharCount id="pf-bio-count" fieldId="pf-bio" count={bio.length} max={LIMITS.artistBio} />
          </div>
        </div>
        <PortfolioEditor draft={draft} onChange={setDraft} />
        <div className="row">
          <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save portfolio'}</button>
          <button type="button" className="btn btn-tertiary" disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
        </div>
      </form>
    );
  }
  return (
    <>
      <SocialLinks links={showcase?.socialLinks} />
      {samples.length === 0 && <div className="empty-note">No pieces yet. Add a few so people can see your style.</div>}
      <div className="grid-4">
        {samples.map((s, i) => <PortfolioPiece key={s._id || i} sample={s} />)}
        {deviceDrafts.map((d, i) => (
          <figure key={`device-${i}`} className="portfolio-piece device-draft">
            <div className="showcase-card-img">
              <ZoomableImage src={d.localImage} alt={d.title || 'Untitled draft'} title={d.title || 'Untitled draft'} caption="Not published yet" />
            </div>
            <figcaption>
              <strong>{d.title || 'Untitled draft'}</strong>
              <span className="chip chip-gold">Not published yet</span>
            </figcaption>
          </figure>
        ))}
      </div>
      {deviceDrafts.length > 0 && (
        <p className="caption">Pieces marked “Not published yet” are saved in this browser only. Open Edit portfolio and save to publish them.</p>
      )}
      <div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            setBio(artistBio); // start from the current public bio
            setDraft(draftFromShowcase(showcase, loadDeviceDrafts(userId)));
          }}
        >
          Edit portfolio
        </button>
      </div>
    </>
  );
}

export default function ProfileView({ user, identity, artistProfile, onProfileChanged }) {
  const profile = artistProfile.status === 'ready' ? artistProfile.profile : null;

  return (
    <main className="main-container">
      <section className="profile-card">
        <Avatar avatar={identity.avatar} name={user.username} size={112} />
        <div className="stack">
          <div>
            <h1 className="h1-display">{identity.name}</h1>
            <span className="muted">@{user.username}</span>
          </div>
          <div className="row">
            <span className="chip chip-peach">{identity.role}</span>
            <span className="caption">Here since {new Date(user.createdAt).toLocaleDateString()}</span>
          </div>
          <div>
            <h2 className="h3-subheading">About me</h2>
            <p className="prose">{identity.bio || 'Nothing here yet. Add a few words in Settings.'}</p>
          </div>
          <div className="row">
            <a className="btn btn-secondary btn-sm" href={buildHash('settings')}>Edit profile</a>
            {profile && <a className="btn btn-tertiary btn-sm" href={buildHash('artist', { id: user.id })}>See public page</a>}
          </div>
        </div>
      </section>

      {artistProfile.status === 'error' && (
        <>
          <ErrorBanner error={artistProfile.error} />
          <div><button type="button" className="btn btn-secondary" onClick={onProfileChanged}>Try again</button></div>
        </>
      )}

      {artistProfile.status === 'none' && user.role !== 'ADMIN' && <ApplyCard />}

      {profile && (
        <>
          <section className="stack">
            <h2 className="h2-heading">Portfolio</h2>
            <PortfolioSection userId={user.id} showcase={profile.showcase} artistBio={profile.bio} onProfileChanged={onProfileChanged} />
          </section>
          <section className="stack">
            <h2 className="h2-heading">Commission tiers</h2>
            <TierManager userId={user.id} />
          </section>
        </>
      )}

      <section className="stack">
        <h2 className="h2-heading">Commissions</h2>
        {canBuy(user) && (
          <Collapsible title="Commissions I've bought" startOpen>
            <OrderList role="client" emptyText="You haven't commissioned anyone yet." />
          </Collapsible>
        )}
        {canSell(user) && profile && (
          <Collapsible title="Commissions I'm making">
            <OrderList role="artist" emptyText="No one has commissioned you yet." />
          </Collapsible>
        )}
        <Collapsible title="All my orders">
          <OrderList role="all" emptyText="Your orders will appear here." />
        </Collapsible>
      </section>
    </main>
  );
}

export function ApplyCard() {
  return (
    <section className="apply-card">
      <div>
        <h2 className="h3-subheading">Open your own shop</h2>
        <p className="muted">Share your portfolio and add a commission tier to get started.</p>
      </div>
      <a className="btn btn-primary" href={buildHash('apply')}>Want to sell art? Apply here</a>
    </section>
  );
}
