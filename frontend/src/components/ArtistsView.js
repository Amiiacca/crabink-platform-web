import React, { useCallback, useEffect, useState } from 'react';
import { artistsApi, formatCents, ordersApi, tiersApi } from '../api/client';
import ErrorBanner from './ErrorBanner';

const CATEGORY_PILLS = [
  { label: 'All', value: '' },
  { label: 'Illustration', value: 'illustration' },
  { label: 'Character Design', value: 'character' },
  { label: 'VTuber Models', value: 'vtuber' },
  { label: 'Emotes', value: 'emote' },
  { label: 'Animation', value: 'animation' },
  { label: 'Reference Sheets', value: 'reference' },
  { label: 'Pixel Art', value: 'pixel' },
  { label: 'Stickers', value: 'sticker' },
];

export default function ArtistsView({
  currentUser,
  studioOpen,
  onToggleStudio,
  onOrderCreated,
  onRequireAuth,
}) {
  const [artists, setArtists] = useState([]);
  const [tiers, setTiers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  // Search filters
  const [searchInput, setSearchInput] = useState('');
  const [activeCategory, setActiveCategory] = useState('');
  const [acceptingOnly, setAcceptingOnly] = useState(false);

  // Selected artist detail
  const [selectedArtist, setSelectedArtist] = useState(null);
  const [selectedTiers, setSelectedTiers] = useState([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // Order creation form for a selected tier
  const [commissioningTier, setCommissioningTier] = useState(null);
  const [briefSummary, setBriefSummary] = useState('');
  const [orderSubmitting, setOrderSubmitting] = useState(false);

  // Artist studio (profile + tier creation)
  const isArtist = currentUser && (currentUser.role === 'ARTIST' || currentUser.role === 'BOTH');
  const [hasOwnProfile, setHasOwnProfile] = useState(false);

  // Profile form state
  const [bio, setBio] = useState('');
  const [acceptingCommissions, setAcceptingCommissions] = useState(true);
  const [defaultUpdateDays, setDefaultUpdateDays] = useState(5);
  const [gracePeriodDays, setGracePeriodDays] = useState(3);
  const [mediumsText, setMediumsText] = useState('Digital Painting, Ink');
  const [tagsText, setTagsText] = useState('character-art, fantasy');
  const [sampleTitle, setSampleTitle] = useState('');
  const [sampleImageUrl, setSampleImageUrl] = useState('');
  const [sampleMedium, setSampleMedium] = useState('');
  const [profileSaving, setProfileSaving] = useState(false);

  // Tier form state
  const [tierTitle, setTierTitle] = useState('');
  const [tierDesc, setTierDesc] = useState('');
  const [tierMediumSummary, setTierMediumSummary] = useState('');
  const [tierPriceCents, setTierPriceCents] = useState(10000);
  const [tierTurnaround, setTierTurnaround] = useState(14);
  const [tierUpdateInterval, setTierUpdateInterval] = useState(4);
  const [tierMaxRevisions, setTierMaxRevisions] = useState(2);
  const [tierSaving, setTierSaving] = useState(false);

  const loadDiscovery = useCallback(async (queryText) => {
    setLoading(true);
    setError(null);
    const q = (queryText !== undefined ? queryText : searchInput).trim() || activeCategory || undefined;
    try {
      const [artistsRes, tiersRes] = await Promise.all([
        artistsApi.list({
          q,
          acceptingCommissions: acceptingOnly ? true : undefined,
          limit: 12,
        }),
        tiersApi.list({
          q,
          limit: 12,
        }),
      ]);
      setArtists(artistsRes.items || []);
      setTiers(tiersRes.items || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [searchInput, activeCategory, acceptingOnly]);

  useEffect(() => {
    loadDiscovery();
  }, [loadDiscovery]);

  useEffect(() => {
    if (!isArtist) {
      setHasOwnProfile(false);
      return;
    }
    artistsApi
      .getById(currentUser.id)
      .then((profile) => {
        setHasOwnProfile(true);
        setBio(profile.bio || '');
        setAcceptingCommissions(Boolean(profile.acceptingCommissions));
        setDefaultUpdateDays(profile.defaultUpdateDays ?? 5);
        setGracePeriodDays(profile.gracePeriodDays ?? 3);
        if (profile.showcase) {
          setMediumsText((profile.showcase.mediums || []).join(', '));
          setTagsText((profile.showcase.tags || []).join(', '));
          const firstSample = profile.showcase.portfolioSamples?.[0];
          if (firstSample) {
            setSampleTitle(firstSample.title || '');
            setSampleImageUrl(firstSample.imageUrl || '');
            setSampleMedium(firstSample.medium || '');
          }
        }
      })
      .catch(() => {
        setHasOwnProfile(false);
      });
  }, [isArtist, currentUser]);

  async function openArtistDetail(userId, preselectTierId = null) {
    setDetailLoading(true);
    setError(null);
    setCommissioningTier(null);
    try {
      const [detail, tiersRes] = await Promise.all([
        artistsApi.getById(userId),
        artistsApi.listTiers(userId),
      ]);
      setSelectedArtist(detail);
      const loadedTiers = tiersRes.items || [];
      setSelectedTiers(loadedTiers);
      if (preselectTierId) {
        const match = loadedTiers.find((t) => t.id === preselectTierId);
        if (match) setCommissioningTier(match);
      }
      window.scrollTo({ top: 360, behavior: 'smooth' });
    } catch (err) {
      setError(err);
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleSaveProfile(e) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setProfileSaving(true);

    const mediums = mediumsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const tags = tagsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const showcase = { mediums, tags };
    if (sampleTitle.trim() && sampleImageUrl.trim() && sampleMedium.trim()) {
      showcase.portfolioSamples = [
        {
          title: sampleTitle.trim(),
          imageUrl: sampleImageUrl.trim(),
          medium: sampleMedium.trim(),
          isFeatured: true,
        },
      ];
    }

    const payload = {
      bio: bio.trim(),
      acceptingCommissions,
      defaultUpdateDays: Number(defaultUpdateDays),
      gracePeriodDays: Number(gracePeriodDays),
      showcase,
    };

    try {
      if (hasOwnProfile) {
        await artistsApi.updateProfile(currentUser.id, payload);
        setNotice('Artist profile and showcase updated.');
      } else {
        await artistsApi.createProfile(payload);
        setHasOwnProfile(true);
        setNotice('Artist profile created in PostgreSQL and showcase in MongoDB.');
      }
      loadDiscovery();
      if (selectedArtist?.userId === currentUser.id) {
        openArtistDetail(currentUser.id);
      }
    } catch (err) {
      setError(err);
    } finally {
      setProfileSaving(false);
    }
  }

  async function handleCreateTier(e) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setTierSaving(true);
    try {
      const created = await tiersApi.create({
        title: tierTitle.trim(),
        description: tierDesc.trim(),
        mediumSummary: tierMediumSummary.trim(),
        basePriceCents: Number(tierPriceCents),
        estimatedTurnaroundDays: Number(tierTurnaround),
        updateIntervalDays: Number(tierUpdateInterval),
        maxRevisions: Number(tierMaxRevisions),
        isActive: true,
      });
      setTierTitle('');
      setTierDesc('');
      setTierMediumSummary('');
      setNotice(`Tier "${created.title}" published (${formatCents(created.basePriceCents)}).`);
      loadDiscovery();
      if (selectedArtist?.userId === currentUser.id) {
        openArtistDetail(currentUser.id);
      }
    } catch (err) {
      setError(err);
    } finally {
      setTierSaving(false);
    }
  }

  async function handleCreateOrder(e) {
    e.preventDefault();
    if (!currentUser) {
      onRequireAuth();
      return;
    }
    setError(null);
    setOrderSubmitting(true);
    try {
      const createdOrder = await ordersApi.create({
        tierId: commissioningTier.id,
        briefSummary: briefSummary.trim(),
      });
      setBriefSummary('');
      setCommissioningTier(null);
      onOrderCreated(createdOrder);
    } catch (err) {
      setError(err);
    } finally {
      setOrderSubmitting(false);
    }
  }

  const artistById = new Map(artists.map((a) => [a.userId, a]));

  return (
    <div>
      {/* Hero Banner (Image 3) */}
      <section className="hero-banner">
        <div className="hero-inner">
          <div className="hero-eyebrow">ART COMMISSIONS &amp; SHOWCASE</div>
          <h1 className="hero-title">
            Support artists
            <br />
            <span className="hero-title-accent">directly</span>
          </h1>
          <p className="hero-subtitle">
            CrabInk connects you with independent artists — request custom pieces,
            review sketches, and unlock final deliverables safely.
          </p>

          <form
            className="hero-search-pill"
            onSubmit={(e) => {
              e.preventDefault();
              loadDiscovery(searchInput);
            }}
          >
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search artists, styles, tiers..."
              aria-label="Search artists, styles, tiers"
            />
            <button type="submit" className="hero-search-btn" disabled={loading}>
              {loading ? 'Searching...' : 'Search'}
            </button>
          </form>

          <div className="hero-footer-row">
            <div className="hero-dots" aria-hidden="true">
              <span className="hero-dot" />
              <span className="hero-dot active" />
              <span className="hero-dot" />
            </div>
            <span style={{ fontSize: 12, color: 'rgba(255,246,233,0.75)' }}>
              Sunset Studio · CrabInk Platform
            </span>
          </div>
        </div>
      </section>

      {/* Main Discovery Content */}
      <section className="section-band">
        <div className="section-container">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />
          {notice && (
            <div className="alert alert-success" role="status">
              <div className="row-between">
                <span>{notice}</span>
                <button
                  type="button"
                  className="btn btn-tertiary btn-sm"
                  onClick={() => setNotice(null)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {/* Artist Studio Drawer (when "For Artists" is active) */}
          {studioOpen && (
            <div className="stack" style={{ gap: 16 }}>
              {!isArtist ? (
                <div className="alert alert-warning">
                  Your account role is <strong>{currentUser?.role}</strong>. Register an{' '}
                  <code>ARTIST</code> or <code>BOTH</code> account to create an artist profile and tiers.
                </div>
              ) : (
                <div className="grid-2">
                  <form className="surface-panel" onSubmit={handleSaveProfile}>
                    <div className="row-between">
                      <h3 className="h3-subheading">
                        {hasOwnProfile ? 'Edit Profile & Showcase' : 'Create Artist Profile'}
                      </h3>
                      <button
                        type="button"
                        className="btn btn-tertiary btn-sm"
                        onClick={() => onToggleStudio(false)}
                      >
                        Close Studio
                      </button>
                    </div>

                    <div className="field">
                      <label htmlFor="artist-bio">Bio</label>
                      <textarea
                        id="artist-bio"
                        className="textarea"
                        value={bio}
                        onChange={(e) => setBio(e.target.value)}
                        placeholder="Describe your style and experience..."
                      />
                    </div>

                    <div className="grid-2">
                      <div className="field">
                        <label htmlFor="artist-upd-days">Update interval (days)</label>
                        <input
                          id="artist-upd-days"
                          className="input"
                          type="number"
                          min={1}
                          max={90}
                          value={defaultUpdateDays}
                          onChange={(e) => setDefaultUpdateDays(e.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="artist-grace-days">Grace period (days)</label>
                        <input
                          id="artist-grace-days"
                          className="input"
                          type="number"
                          min={0}
                          max={30}
                          value={gracePeriodDays}
                          onChange={(e) => setGracePeriodDays(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="field">
                      <label htmlFor="artist-mediums">Mediums (comma-separated)</label>
                      <input
                        id="artist-mediums"
                        className="input"
                        type="text"
                        value={mediumsText}
                        onChange={(e) => setMediumsText(e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="artist-tags">Tags (comma-separated)</label>
                      <input
                        id="artist-tags"
                        className="input"
                        type="text"
                        value={tagsText}
                        onChange={(e) => setTagsText(e.target.value)}
                      />
                    </div>

                    <hr className="divider" />
                    <div className="section-label">Portfolio Sample (optional)</div>

                    <div className="grid-2">
                      <div className="field">
                        <label htmlFor="sample-title">Title</label>
                        <input
                          id="sample-title"
                          className="input"
                          type="text"
                          value={sampleTitle}
                          onChange={(e) => setSampleTitle(e.target.value)}
                          placeholder="e.g. Sunset Crab"
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="sample-medium">Medium</label>
                        <input
                          id="sample-medium"
                          className="input"
                          type="text"
                          value={sampleMedium}
                          onChange={(e) => setSampleMedium(e.target.value)}
                          placeholder="e.g. Digital Painting"
                        />
                      </div>
                    </div>

                    <div className="field">
                      <label htmlFor="sample-url">Image URL (https://...)</label>
                      <input
                        id="sample-url"
                        className="input"
                        type="url"
                        value={sampleImageUrl}
                        onChange={(e) => setSampleImageUrl(e.target.value)}
                        placeholder="https://cdn.example.com/artwork.png"
                      />
                    </div>

                    <label className="row" style={{ fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={acceptingCommissions}
                        onChange={(e) => setAcceptingCommissions(e.target.checked)}
                      />
                      Currently accepting commissions
                    </label>

                    <button className="btn btn-primary" type="submit" disabled={profileSaving}>
                      {profileSaving ? 'Saving...' : hasOwnProfile ? 'Update Profile' : 'Create Profile'}
                    </button>
                  </form>

                  <form className="surface-panel" onSubmit={handleCreateTier}>
                    <div className="row-between">
                      <h3 className="h3-subheading">Create Commission Tier</h3>
                      <span className="chip chip-peach">50/50 Split</span>
                    </div>

                    <div className="field">
                      <label htmlFor="tier-title">Tier Title</label>
                      <input
                        id="tier-title"
                        className="input"
                        type="text"
                        required
                        minLength={2}
                        maxLength={120}
                        value={tierTitle}
                        onChange={(e) => setTierTitle(e.target.value)}
                        placeholder="e.g. Chibi character full body"
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="tier-medium">Medium / Format Summary</label>
                      <input
                        id="tier-medium"
                        className="input"
                        type="text"
                        required
                        minLength={2}
                        maxLength={255}
                        value={tierMediumSummary}
                        onChange={(e) => setTierMediumSummary(e.target.value)}
                        placeholder="Digital Painting / 300 DPI PNG"
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="tier-desc">Description</label>
                      <textarea
                        id="tier-desc"
                        className="textarea"
                        required
                        value={tierDesc}
                        onChange={(e) => setTierDesc(e.target.value)}
                        placeholder="What is included in this tier..."
                      />
                    </div>

                    <div className="grid-2">
                      <div className="field">
                        <label htmlFor="tier-price">Base Price (cents, min 100)</label>
                        <input
                          id="tier-price"
                          className="input"
                          type="number"
                          required
                          min={100}
                          max={100000000}
                          value={tierPriceCents}
                          onChange={(e) => setTierPriceCents(e.target.value)}
                        />
                        <span className="caption">
                          {formatCents(tierPriceCents)} (Deposit:{' '}
                          {formatCents(Math.floor(Number(tierPriceCents || 0) / 2))})
                        </span>
                      </div>
                      <div className="field">
                        <label htmlFor="tier-turnaround">Turnaround (days)</label>
                        <input
                          id="tier-turnaround"
                          className="input"
                          type="number"
                          required
                          min={1}
                          max={365}
                          value={tierTurnaround}
                          onChange={(e) => setTierTurnaround(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="grid-2">
                      <div className="field">
                        <label htmlFor="tier-interval">Update Interval (days)</label>
                        <input
                          id="tier-interval"
                          className="input"
                          type="number"
                          required
                          min={1}
                          max={90}
                          value={tierUpdateInterval}
                          onChange={(e) => setTierUpdateInterval(e.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="tier-revisions">Max Revisions</label>
                        <input
                          id="tier-revisions"
                          className="input"
                          type="number"
                          min={0}
                          max={20}
                          value={tierMaxRevisions}
                          onChange={(e) => setTierMaxRevisions(e.target.value)}
                        />
                      </div>
                    </div>

                    <button
                      className="btn btn-primary"
                      type="submit"
                      disabled={tierSaving || !hasOwnProfile}
                    >
                      {tierSaving ? 'Publishing...' : 'Publish Tier'}
                    </button>
                  </form>
                </div>
              )}
            </div>
          )}

          {/* Category Pills (Image 1) */}
          <div className="row-between">
            <div className="category-pills" role="group" aria-label="Commission categories">
              {CATEGORY_PILLS.map((pill) => (
                <button
                  key={pill.label}
                  type="button"
                  className={`category-pill ${activeCategory === pill.value ? 'active' : ''}`}
                  onClick={() => {
                    setActiveCategory(pill.value);
                    setSearchInput('');
                  }}
                >
                  {pill.label}
                </button>
              ))}
            </div>

            <label className="row" style={{ fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={acceptingOnly}
                onChange={(e) => setAcceptingOnly(e.target.checked)}
              />
              Open now only
            </label>
          </div>

          {/* Selected Artist Detail Panel */}
          {selectedArtist && (
            <div className="card">
              <div className="card-banner" />
              <div className="card-body">
                <div className="row-between">
                  <div>
                    <h2 className="h2-heading">{selectedArtist.displayName}</h2>
                    <span className="caption">@{selectedArtist.username}</span>
                  </div>
                  <div className="row">
                    <span
                      className={`chip ${
                        selectedArtist.acceptingCommissions ? 'chip-success' : 'chip-gold'
                      }`}
                    >
                      {selectedArtist.acceptingCommissions ? 'Open' : 'Paused'}
                    </span>
                    <button
                      type="button"
                      className="btn btn-tertiary btn-sm"
                      onClick={() => setSelectedArtist(null)}
                    >
                      Close
                    </button>
                  </div>
                </div>

                {selectedArtist.bio && <p>{selectedArtist.bio}</p>}

                <div className="row">
                  {(selectedArtist.showcase?.mediums || []).map((m) => (
                    <span key={m} className="chip chip-violet">
                      {m}
                    </span>
                  ))}
                  {(selectedArtist.showcase?.tags || []).map((t) => (
                    <span key={t} className="chip chip-peach">
                      #{t}
                    </span>
                  ))}
                </div>

                {selectedArtist.showcase?.portfolioSamples?.length > 0 && (
                  <div className="stack">
                    <div className="section-label">Portfolio Showcase</div>
                    <div className="grid-4">
                      {selectedArtist.showcase.portfolioSamples.map((sample, idx) => (
                        <div key={sample._id || idx} className="showcase-card">
                          <div className="showcase-card-img">
                            <img src={sample.imageUrl} alt={sample.title} />
                          </div>
                          <strong>{sample.title}</strong>
                          <span className="caption">{sample.medium}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <hr className="divider" />
                <div className="section-label">Commission Tiers</div>

                {detailLoading ? (
                  <p className="caption">Loading tiers...</p>
                ) : selectedTiers.length === 0 ? (
                  <p className="caption">No active tiers published yet.</p>
                ) : (
                  <div className="grid-2">
                    {selectedTiers.map((tier) => (
                      <div key={tier.id} className="surface-panel" style={{ gap: 10 }}>
                        <div className="row-between">
                          <strong>{tier.title}</strong>
                          <span className="chip chip-primary">{formatCents(tier.basePriceCents)}</span>
                        </div>
                        <p style={{ fontSize: 13 }}>{tier.description}</p>
                        <div className="caption">
                          {tier.mediumSummary} · {tier.estimatedTurnaroundDays}d turnaround ·{' '}
                          {tier.maxRevisions} revisions
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={!selectedArtist.acceptingCommissions}
                          onClick={() => setCommissioningTier(tier)}
                        >
                          Commission This Tier
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {commissioningTier && (
                  <form
                    className="surface-panel"
                    style={{ background: '#FFF6E9', borderColor: 'var(--primary)' }}
                    onSubmit={handleCreateOrder}
                  >
                    <div className="row-between">
                      <h3 className="h3-subheading">
                        Request: {commissioningTier.title} ({formatCents(commissioningTier.basePriceCents)})
                      </h3>
                      <button
                        type="button"
                        className="btn btn-tertiary btn-sm"
                        onClick={() => setCommissioningTier(null)}
                      >
                        Cancel
                      </button>
                    </div>
                    <p className="caption">
                      50% Deposit:{' '}
                      <strong>{formatCents(Math.floor(commissioningTier.basePriceCents / 2))}</strong> ·
                      Final Balance:{' '}
                      <strong>
                        {formatCents(
                          commissioningTier.basePriceCents - Math.floor(commissioningTier.basePriceCents / 2),
                        )}
                      </strong>
                    </p>
                    <div className="field">
                      <label htmlFor="order-brief">Commission Brief (min 10 characters)</label>
                      <textarea
                        id="order-brief"
                        className="textarea"
                        required
                        minLength={10}
                        maxLength={5000}
                        value={briefSummary}
                        onChange={(e) => setBriefSummary(e.target.value)}
                        placeholder="Describe your character, pose, mood, and references..."
                      />
                    </div>
                    <button className="btn btn-primary" type="submit" disabled={orderSubmitting}>
                      {orderSubmitting ? 'Creating order...' : 'Confirm & Create Order'}
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}

          {/* Section 1: OPEN NOW / Trending commissions (Image 1) */}
          <div className="stack" style={{ gap: 14 }}>
            <div>
              <div className="section-label">OPEN NOW</div>
              <h2 className="h2-heading">Trending commissions</h2>
            </div>

            {artists.length === 0 && !loading ? (
              <div className="alert alert-info">No artists found matching your filter.</div>
            ) : (
              <div className="grid-4">
                {artists.map((artist) => (
                  <article
                    key={artist.userId}
                    className="vgen-card"
                    style={{ cursor: 'pointer' }}
                    onClick={() => openArtistDetail(artist.userId)}
                  >
                    <div className="vgen-card-media">
                      <span
                        className={`vgen-card-badge ${artist.acceptingCommissions ? '' : 'closed'}`}
                      >
                        {artist.acceptingCommissions ? 'Open' : 'Closed'}
                      </span>
                    </div>
                    <div className="vgen-card-body">
                      <span className="vgen-card-handle">@{artist.username}</span>
                      <div className="vgen-card-title">{artist.displayName}</div>
                      <p className="caption" style={{ lineHeight: 1.4 }}>
                        {artist.bio
                          ? artist.bio.slice(0, 72) + (artist.bio.length > 72 ? '…' : '')
                          : 'Independent CrabInk artist'}
                      </p>
                      <div className="vgen-card-footer">
                        <span className="caption">
                          {artist.completedOrdersCount} completed
                        </span>
                        <span className="vgen-price">
                          {artist.startingPriceCents !== null
                            ? `From ${formatCents(artist.startingPriceCents)}`
                            : 'View profile'}
                        </span>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Section 2: Lavender Band - ARTIST SHOWCASE / Featured tiers (Image 2) */}
      <section className="section-band section-band-lavender">
        <div className="section-container">
          <div>
            <div className="section-label">ARTIST SHOWCASE</div>
            <h2 className="h2-heading">Commission tiers &amp; services</h2>
          </div>

          {tiers.length === 0 && !loading ? (
            <div className="alert alert-info">No commission tiers published yet.</div>
          ) : (
            <div className="grid-4">
              {tiers.map((tier) => {
                const owner = artistById.get(tier.artistId);
                return (
                  <article key={tier.id} className="showcase-card">
                    <div className="showcase-card-img" />
                    <div>
                      <div className="vgen-card-title">{tier.title}</div>
                      <div className="caption">
                        {owner ? `by @${owner.username}` : tier.mediumSummary}
                      </div>
                    </div>
                    <div className="vgen-card-footer" style={{ paddingTop: 4 }}>
                      <strong style={{ fontSize: 16, color: 'var(--plum-900)' }}>
                        {formatCents(tier.basePriceCents)}
                      </strong>
                      <button
                        type="button"
                        className="btn-violet-pill"
                        onClick={() => openArtistDetail(tier.artistId, tier.id)}
                      >
                        Commission
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
