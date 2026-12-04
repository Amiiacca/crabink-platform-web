import React, { useState } from 'react';
import { artistsApi, tiersApi } from '../api/client';
import { forgetArtist } from '../lib/marketplace';
import { sellerOnlyBlockReasons } from '../lib/orders';
import { buildHash } from '../lib/router';
import { Crab } from './Art';
import ErrorBanner from './ErrorBanner';
import InfoTip, { SELLER_ONLY_HELP } from './InfoTip';
import { useToast } from './Toast';
import PortfolioEditor, { bodyTooLarge, draftFromShowcase, hasPortfolio, showcaseFromDraft } from './PortfolioEditor';
import { LIMITS, clampText, overLimitMessage } from '../lib/limits';
import CharCount from './CharCount';
import { EMPTY_TIER, TierFields, tierPayload, tierProblem } from './Tiers';

export default function ApplyView({ user, artistProfile, defaultBio, onProfileChanged, onRoleChanged }) {
  const [step, setStep] = useState('portfolio');
  const [bio, setBio] = useState(defaultBio);
  const [portfolio, setPortfolio] = useState(() => draftFromShowcase(null));
  const [tiers, setTiers] = useState([{ key: 1, draft: EMPTY_TIER }]);
  const [profileSaved, setProfileSaved] = useState(false);
  // Off: the account can sell and buy (BOTH). On: selling only (ARTIST).
  const [sellerOnly, setSellerOnly] = useState(false);
  // Reasons the API refused seller-only (open purchases); shown next to the choice.
  const [sellerOnlyBlocked, setSellerOnlyBlocked] = useState([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false); // last attempt failed (the toast says why)
  const toast = useToast();
  const [hint, setHint] = useState('');

  async function finish(e) {
    e.preventDefault();
    const problem = tiers.map((t) => tierProblem(t.draft)).find(Boolean);
    if (problem) {
      toast.error(problem, { title: 'Your shop isn’t open yet' });
      return;
    }
    setFailed(false);
    setBusy(true);
    try {
      if (!profileSaved) {
        const body = {
          bio: bio.trim(),
          acceptingCommissions: true,
          showcase: showcaseFromDraft(portfolio),
          sellerOnly,
        };
        const tooLarge = bodyTooLarge(body);
        if (tooLarge) {
          throw new Error(`Your portfolio is ${tooLarge} MB, over the 4 MB limit. Remove or replace a few uploaded pieces, or use web addresses for some.`);
        }
        await artistsApi.createProfile(body);
        // The API changed the role (BOTH or ARTIST) in the same step; pick it up.
        await onRoleChanged?.();
        setProfileSaved(true);
      }
      // Tiers that were saved leave the list, so a retry never publishes one twice.
      for (const tier of tiers) {
        await tiersApi.create({ ...tierPayload(tier.draft), isActive: true });
        setTiers((list) => list.filter((t) => t.key !== tier.key));
      }
      setStep('done');
      toast.success('People can commission you now.', { title: 'Your shop is open', celebrate: true });
      window.scrollTo?.(0, 0);
    } catch (err) {
      setFailed(true);
      const reasons = sellerOnlyBlockReasons(err);
      setSellerOnlyBlocked(reasons);
      if (reasons.length) {
        toast.error(`${reasons.join(' ')} Or leave “Become only an artist?” off to open your shop now.`, { title: 'You can’t become only an artist yet' });
      } else {
        toast.error(err, { title: 'Your shop isn’t open yet' });
      }
    } finally {
      forgetArtist(user.id);
      await onProfileChanged(); // even after a partial failure, so the profile is never forgotten
      setBusy(false);
    }
  }

  const page = (children) => <main className="main-container narrow">{children}</main>;

  if (step === 'done') {
    return page(
      <div className="celebrate">
        <Crab size={140} />
        <h1 className="h1-display">Your shop is open</h1>
        <p className="muted">Your portfolio and tiers are live, and people can commission you now.</p>
        {sellerOnly && <p className="caption">This account is seller-only. You can change that in Settings.</p>}
        <div className="row">
          <a className="btn btn-primary" href={buildHash('profile')}>Go to my profile</a>
          <a className="btn btn-secondary" href={buildHash('artist', { id: user.id })}>See my public page</a>
        </div>
      </div>,
    );
  }

  if (user.role === 'ADMIN') {
    return page(
      <>
        <h1 className="h1-display">Want to sell art?</h1>
        <div className="alert alert-warning">Admin accounts cannot open a shop.</div>
      </>,
    );
  }

  if (artistProfile.status === 'loading' && !profileSaved) return page(<p className="caption">Checking your account…</p>);
  if (artistProfile.status === 'error' && !profileSaved) {
    return page(
      <>
        <ErrorBanner error={artistProfile.error} />
        <div><button type="button" className="btn btn-secondary" onClick={onProfileChanged}>Try again</button></div>
      </>,
    );
  }
  if (artistProfile.status === 'ready' && !profileSaved) {
    return page(
      <>
        <h1 className="h1-display">You&apos;re already an artist here</h1>
        <p className="muted">Edit your portfolio and tiers from your profile.</p>
        <div><a className="btn btn-primary" href={buildHash('profile')}>Go to my profile</a></div>
      </>,
    );
  }

  return page(
    <>
      <div>
        <h1 className="h1-display">Want to sell art?</h1>
        <p className="muted">Share some work, add a tier, and your shop opens as soon as you finish.</p>
      </div>
      <ol className="steps">
        <li aria-current={step === 'portfolio' ? 'step' : undefined} className={step === 'portfolio' ? 'active' : ''}>Portfolio</li>
        <li aria-current={step === 'tiers' ? 'step' : undefined} className={step === 'tiers' ? 'active' : ''}>Commission tiers</li>
      </ol>
      {profileSaved && failed && (
        <div className="alert alert-info">Your portfolio is saved. Only the tiers below still need publishing.</div>
      )}

      {step === 'portfolio' ? (
        <form
          className="surface-panel"
          onSubmit={(e) => {
            e.preventDefault();
            const bioProblem = overLimitMessage('“About you and your art”', bio, LIMITS.artistBio);
            if (bioProblem) {
              setHint(bioProblem);
              return;
            }
            if (!hasPortfolio(portfolio)) {
              setHint('Add at least one portfolio piece (from your device or a web address) or a link so people can see your work.');
              return;
            }
            setHint('');
            setStep('tiers');
            window.scrollTo?.(0, 0);
          }}
        >
          <div className="field">
            <label htmlFor="apply-bio">About you and your art</label>
            <textarea
              id="apply-bio"
              className="textarea fixed rows-6"
              rows={6}
              required
              maxLength={LIMITS.artistBio}
              aria-describedby="apply-bio-count"
              value={bio}
              onChange={(e) => setBio((prev) => clampText(prev, e.target.value, LIMITS.artistBio))}
            />
            <div className="field-foot">
              <CharCount id="apply-bio-count" fieldId="apply-bio" count={bio.length} max={LIMITS.artistBio} />
            </div>
          </div>
          <PortfolioEditor draft={portfolio} onChange={setPortfolio} />
          {hint && <div className="alert alert-warning" role="alert">{hint}</div>}
          <div><button className="btn btn-primary" type="submit">Next: commission tiers</button></div>
        </form>
      ) : (
        <form className="stack" onSubmit={finish}>
          {tiers.map((t, i) => (
            <section key={t.key} className="surface-panel">
              <div className="row-between">
                <h2 className="h3-subheading">Tier {i + 1}</h2>
                {tiers.length > 1 && (
                  <button type="button" className="btn btn-tertiary btn-sm" disabled={busy} onClick={() => setTiers(tiers.filter((x) => x.key !== t.key))}>
                    Remove
                  </button>
                )}
              </div>
              <TierFields
                idPrefix={`apply-tier-${t.key}`}
                draft={t.draft}
                onChange={(draft) => setTiers((list) => list.map((x) => (x.key === t.key ? { ...x, draft } : x)))}
              />
            </section>
          ))}
          <div className="row">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => setTiers([...tiers, { key: Math.max(...tiers.map((t) => t.key)) + 1, draft: EMPTY_TIER }])}
            >
              Add another tier
            </button>
          </div>
          <section className="surface-panel seller-only-choice">
            <div className="row nowrap">
              <label className="check-label" htmlFor="apply-seller-only">
                <input
                  id="apply-seller-only"
                  type="checkbox"
                  checked={sellerOnly}
                  disabled={busy || profileSaved}
                  onChange={(e) => {
                    setSellerOnly(e.target.checked);
                    setSellerOnlyBlocked([]);
                  }}
                />
                Become only an artist?
              </label>
              <InfoTip id="apply-seller-only-help" text={SELLER_ONLY_HELP} label="About becoming only an artist" />
            </div>
            <p className="caption">
              {sellerOnly
                ? 'This account will only sell. It won’t be able to commission other artists.'
                : 'Leave this off to keep commissioning other artists from this account too.'}
            </p>
            {sellerOnlyBlocked.length > 0 && (
              <div className="alert alert-warning seller-only-blocked" role="alert" id="apply-seller-only-blocked">
                <strong>You can’t switch to seller-only yet.</strong>
                <ul>
                  {sellerOnlyBlocked.map((reason) => <li key={reason}>{reason}</li>)}
                </ul>
                <span className="caption">Your bought orders stay in My Orders either way.</span>
              </div>
            )}
          </section>
          <div className="row">
            <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Opening your shop…' : 'Open my shop'}</button>
            {!profileSaved && (
              <button type="button" className="btn btn-tertiary" disabled={busy} onClick={() => setStep('portfolio')}>Back</button>
            )}
          </div>
        </form>
      )}
    </>,
  );
}
