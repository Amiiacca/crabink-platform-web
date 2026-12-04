import React, { useCallback, useEffect, useState } from 'react';
import { artistsApi, authApi } from '../api/client';
import { PRESETS, fileToAvatar, savePrefs } from '../lib/identity';
import { IMAGE_ACCEPT } from '../lib/images';
import { forgetArtist } from '../lib/marketplace';
import { sellerOnlyBlockReasons } from '../lib/orders';
import { buildHash } from '../lib/router';
import { safeHttpUrl } from '../lib/url';
import { Avatar } from './Art';
import { CrabAlertsSwitch } from './Notifications';
import { LIMITS, clampText, overLimitMessage } from '../lib/limits';
import CharCount from './CharCount';
import FundsPanel from './FundsPanel';
import { useLeaveGuard } from './LeaveGuard';
import LimitNote from './LimitNote';
import PasswordInput from './PasswordInput';
import InfoTip, { SELLER_ONLY_HELP } from './InfoTip';
import { ApplyCard } from './ProfileView';
import { useToast } from './Toast';

/** docs/openapi.json UpdateArtistProfileRequest.commissionCap */
export const COMMISSION_CAP_MIN = 1;
export const COMMISSION_CAP_MAX = 100;
export const AUTO_CLOSE_QUESTION = 'How many comms will you take after activating this toggle?';
export const AUTO_CLOSE_WARNING = 'Wait — before you activate this option, make sure to finish other commissions first (or your current open commissions will count toward this limit).';

/** A whole number of open commissions in range, or null. */
export function parseCommissionCap(text) {
  const v = String(text ?? '').trim();
  if (!/^\d{1,3}$/.test(v)) return null;
  const n = Number(v);
  return n >= COMMISSION_CAP_MIN && n <= COMMISSION_CAP_MAX ? n : null;
}

/**
 * What buyers will see, from the artist's switch, the auto-close limit and how
 * many commissions are open. Mirrors ArtistDetail.openForCommissions.
 */
export function availabilityOf({ open, cap, openCount }) {
  if (!open) return 'closed';
  if (cap !== null && openCount >= cap) return 'at-limit';
  return 'taking';
}

/** Sections in the sidebar; which ones an account gets depends on its role. */
function sectionsFor(user, hasProfile) {
  const list = [['account', 'Account info']];
  if (hasProfile) list.push(['artist', 'Artist details']);
  if (user.role === 'ARTIST') list.push(['funds', 'Earnings & Payouts']);
  else if (user.role !== 'ADMIN') list.push(['funds', 'Funds']);
  list.push(['notifications', 'Notifications']);
  return list;
}

/** Same picture? (null means the default crab) */
export const sameAvatar = (a, b) => (a?.kind ?? null) === (b?.kind ?? null) && (a?.value ?? null) === (b?.value ?? null);

/** Tells Settings whether a card has edits that are not saved yet (cleared when the card goes away). */
function useReportDirty(onDirty, key, dirty) {
  useEffect(() => {
    onDirty?.(key, dirty);
  }, [onDirty, key, dirty]);
  useEffect(() => () => onDirty?.(key, false), [onDirty, key]);
}

export default function SettingsView({
  user, identity, prefs, artistProfile, section, onPrefsChanged, onProfileChanged, onRoleChanged, onUserChanged,
}) {
  const profile = artistProfile.status === 'ready' ? artistProfile.profile : null;
  // The artist profile could not be read (not "no profile": that is status 'none').
  // Picture and name still work; the bio may live on that profile, so it waits.
  const profileFailed = artistProfile.status === 'error';
  const [retrying, setRetrying] = useState(false);
  const sections = sectionsFor(user, Boolean(profile));
  const current = sections.some(([key]) => key === section) ? section : 'account';
  // Cards with unsaved edits; leaving Settings or switching sections asks first.
  const [dirty, setDirty] = useState({});
  const onDirty = useCallback((key, value) => {
    setDirty((d) => (Boolean(d[key]) === value ? d : { ...d, [key]: value }));
  }, []);
  const leaveDialog = useLeaveGuard(Object.values(dirty).some(Boolean));

  async function retryProfile() {
    setRetrying(true);
    try {
      await onProfileChanged();
    } finally {
      setRetrying(false);
    }
  }

  const title = sections.find(([key]) => key === current)[1];
  return (
    <main className="main-container settings-page">
      {/* The rule under this block (index.css .settings-header) sets the page title apart from the sections. */}
      <div className="settings-header">
        <h1 className="h1-display">Settings</h1>
        <p className="muted">How you show up on CrabInk.</p>
      </div>

      {profileFailed && (
        <div className="alert alert-error settings-profile-error" role="alert">
          <div className="stack tight">
            <strong>Your artist details couldn’t load.</strong>
            <span>
              {artistProfile.error?.message || 'Something went wrong.'} You can still change your picture and display name;
              your bio and artist settings come back once they load.
            </span>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={retryProfile} disabled={retrying}>
            {retrying ? 'Trying…' : 'Try again'}
          </button>
        </div>
      )}

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          <div className="settings-who">
            <Avatar avatar={identity.avatar} name={user.username} size={44} />
            <div className="stack tight">
              <strong>{identity.name}</strong>
              <span className="caption">@{user.username}</span>
              <span className="chip chip-peach">{identity.role}</span>
            </div>
          </div>
          <ul>
            {sections.map(([key, label]) => (
              <li key={key}>
                <a
                  href={buildHash('settings', { params: key === 'account' ? {} : { section: key } })}
                  className={key === current ? 'is-current' : undefined}
                  aria-current={key === current ? 'page' : undefined}
                >
                  {label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        {/* Its own grid row, so the sidebar and the first card start on the same line. */}
        <h2 id="settings-section-title" className="h2-heading settings-title">{title}</h2>
        <div className="settings-content" aria-labelledby="settings-section-title">
          {current === 'account' && (
            <AccountSection
              user={user}
              identity={identity}
              prefs={prefs}
              profile={profile}
              profileFailed={profileFailed}
              onPrefsChanged={onPrefsChanged}
              onProfileChanged={onProfileChanged}
              onUserChanged={onUserChanged}
              onDirty={onDirty}
            />
          )}
          {current === 'account' && <ChangePasswordCard onDirty={onDirty} />}
          {current === 'account' && artistProfile.status === 'none' && user.role !== 'ADMIN' && <ApplyCard />}
          {current === 'artist' && profile && (
            <ArtistSection user={user} profile={profile} onProfileChanged={onProfileChanged} onRoleChanged={onRoleChanged} onDirty={onDirty} />
          )}
          {current === 'funds' && <FundsPanel key={user.role} user={user} />}
          {current === 'notifications' && <NotificationSettings user={user} />}
        </div>
      </div>
      {leaveDialog}
    </main>
  );
}

// ---------------------------------------------------------------------------
// Account info: picture, bio, account details (display name is the only
// editable detail; username and email are read-only)
// ---------------------------------------------------------------------------
function AccountSection({ user, identity, prefs, profile, profileFailed, onPrefsChanged, onProfileChanged, onUserChanged, onDirty }) {
  // The picture shown here is a draft: header, profile and storage change only on Save changes.
  const [avatar, setAvatar] = useState(prefs.avatar);
  const [imageUrl, setImageUrl] = useState(prefs.avatar?.kind === 'url' ? prefs.avatar.value : '');
  const [preparing, setPreparing] = useState(false);
  const [savedName, setSavedName] = useState(identity.name);
  const [displayName, setDisplayName] = useState(identity.name);
  const [bio, setBio] = useState(identity.bio);
  // A bio saved before the 300 limit (or written in Edit portfolio, up to 1000)
  // may be longer: it is kept as-is unless edited here.
  const [savedBio, setSavedBio] = useState(identity.bio);
  const bioChanged = bio !== savedBio;
  const avatarChanged = !sameAvatar(avatar, prefs.avatar);
  // An address typed but not applied with "Use image" is an unsaved edit too.
  const urlTyped = imageUrl.trim() !== (avatar?.kind === 'url' ? avatar.value : '');
  useReportDirty(onDirty, 'account', avatarChanged || urlTyped || bioChanged || displayName !== savedName);
  const bioOver = bio.length > LIMITS.userBio;
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  /** Stages a picture in the preview; nothing is stored until Save changes. */
  function applyAvatar(next) {
    setAvatar(next);
    setImageUrl(next?.kind === 'url' ? next.value : '');
  }

  async function onFile(e) {
    const [file] = e.target.files;
    e.target.value = ''; // choosing the same file again still triggers a change
    if (!file) return;
    setPreparing(true);
    try {
      applyAvatar(await fileToAvatar(file));
    } catch (err) {
      toast.error(err.message, { title: 'That picture didn’t work' });
    } finally {
      setPreparing(false);
    }
  }

  function applyUrl() {
    const safe = safeHttpUrl(imageUrl);
    if (!safe) {
      toast.error('Enter a web address that starts with https://', { title: 'That address didn’t work' });
      return;
    }
    applyAvatar({ kind: 'url', value: safe });
  }

  async function save(e) {
    e.preventDefault();
    const bioProblem = bioChanged && !profileFailed ? overLimitMessage('Your bio', bio, LIMITS.userBio) : '';
    if (bioProblem) {
      toast.error(bioProblem, { title: 'Bio too long' });
      return;
    }
    const name = displayName.trim();
    if (!name) {
      toast.error('Enter the name other people should see.', { title: 'Display name is empty' });
      return;
    }
    setBusy(true);
    try {
      if (profile && bioChanged) {
        await artistsApi.updateProfile(user.id, { bio: bio.trim() });
      }
      if (name !== user.displayName) {
        const res = await authApi.updateMe({ displayName: name });
        if (res?.user) onUserChanged?.(res.user);
      }
      setDisplayName(name);
      setSavedName(name);
      setSavedBio(bio);
      if (profile && (bioChanged || name !== user.displayName)) {
        forgetArtist(user.id); // the public artist page shows the new name and bio
        await onProfileChanged();
      }
      const next = {
        avatar,
        displayName: '', // the account's own name (saved above) is the one everyone sees
        // Unknown profile: keep whatever bio this browser already had.
        bio: profile ? '' : profileFailed ? prefs.bio : bio.trim(),
      };
      if (savePrefs(user.id, next)) {
        toast.success('Saved.', avatarChanged ? { title: 'Profile picture updated' } : undefined);
      } else {
        toast.info('Your name is saved. This browser would not store your picture or bio, so they will reset on reload.', { title: 'Only partly saved' });
      }
      onPrefsChanged(next);
    } catch (err) {
      toast.error(err, { title: 'Your settings weren’t saved' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={save}>
      <section className="surface-panel" aria-labelledby="set-picture-title">
        <h3 id="set-picture-title" className="h3-subheading">Profile picture</h3>
        <div className="avatar-editor">
          <Avatar avatar={avatar} name={user.username} size={112} />
          <div className="stack">
            <div className="row" role="group" aria-label="Crab pictures">
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="preset-button"
                  aria-label={p.label}
                  aria-pressed={avatar?.kind === 'preset' && avatar.value === p.id}
                  onClick={() => applyAvatar({ kind: 'preset', value: p.id })}
                >
                  <Avatar avatar={{ kind: 'preset', value: p.id }} size={44} />
                </button>
              ))}
            </div>
            <div className="row">
              <label className={`btn btn-secondary btn-sm file-button ${preparing ? 'is-busy' : ''}`}>
                {preparing ? 'Preparing…' : 'Upload a picture'}
                <input type="file" accept={IMAGE_ACCEPT} disabled={preparing} onChange={onFile} aria-describedby="avatar-file-hint" />
              </label>
              {avatar && (
                <button type="button" className="btn btn-tertiary btn-sm" onClick={() => applyAvatar(null)}>
                  Use default
                </button>
              )}
            </div>
            <div className="inline-field">
              <label htmlFor="set-avatar-url" className="caption">Or use an image address</label>
              <div className="row nowrap">
                <input id="set-avatar-url" className="input" type="url" value={imageUrl} onChange={(e) => setImageUrl(e.target.value)} placeholder="https://" />
                <button type="button" className="btn btn-secondary btn-sm" onClick={applyUrl}>Use image</button>
              </div>
            </div>
            <span id="avatar-file-hint" className="caption">PNG, JPEG, WebP or GIF up to 5 MB. It is cropped to a square and shrunk to 256px.</span>
          </div>
        </div>
        <p className="caption">
          {avatarChanged ? 'Preview only: press Save changes to use this picture. ' : ''}
          Pictures are kept in this browser only, so only you can see them for now.
        </p>
      </section>

      {/* Not labelled by its heading: "Bio" is the textarea's own label. */}
      <section className="surface-panel">
        <h3 id="set-bio-title" className="h3-subheading">Bio</h3>
        <div className="field">
          <label htmlFor="set-bio">Bio</label>
          <textarea
            id="set-bio"
            className="textarea fixed rows-4"
            rows={4}
            maxLength={LIMITS.userBio}
            aria-describedby="set-bio-count set-bio-hint"
            disabled={profileFailed}
            value={bio}
            onChange={(e) => setBio((prev) => clampText(prev, e.target.value, LIMITS.userBio))}
          />
          <LimitNote htmlFor="set-bio" />
          {bioOver && (
            <span className="field-warning" role="status">
              This bio is {bio.length.toLocaleString()} characters, longer than the {LIMITS.userBio} allowed here. It stays as it is
              unless you edit it; to save an edit, shorten it to {LIMITS.userBio}.
              {profile && ' For a longer artist bio (up to 1,000), use Edit portfolio on your Profile.'}
            </span>
          )}
          <div className="field-foot">
            <span className="caption" id="set-bio-hint">
              {profileFailed
                ? 'Available again once your artist details load.'
                : profile
                  ? 'Shown on your public artist page. Edit portfolio on your Profile allows up to 1,000 characters.'
                  : 'Saved in this browser for you until you open a shop.'}
            </span>
            <CharCount id="set-bio-count" fieldId="set-bio" count={bio.length} max={LIMITS.userBio} />
          </div>
        </div>
      </section>

      <section className="surface-panel" aria-labelledby="set-details-title">
        <h3 id="set-details-title" className="h3-subheading">Account details</h3>
        <div className="account-details">
          <div className="field">
            <label htmlFor="set-username">Username</label>
            <input id="set-username" className="input" value={`@${user.username}`} readOnly aria-describedby="set-readonly-hint" />
          </div>
          <div className="field">
            <label htmlFor="set-name">Display name</label>
            <input id="set-name" className="input" required maxLength={100} value={displayName} onChange={(e) => setDisplayName(e.target.value)} aria-describedby="set-name-hint" />
            <LimitNote htmlFor="set-name" />
            <span className="caption" id="set-name-hint">
              The name other people see on your artist page, orders and conversations.
            </span>
          </div>
          <div className="field">
            <label htmlFor="set-email">Email</label>
            <input id="set-email" className="input" type="email" value={user.email} readOnly aria-describedby="set-readonly-hint" />
          </div>
        </div>
        <span className="caption" id="set-readonly-hint">Your username and email can’t be changed.</span>
      </section>

      <div><button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</button></div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Change password (PATCH /api/auth/password)
// ---------------------------------------------------------------------------
export const PASSWORD_MIN_CHARS = 12;
export const PASSWORD_MAX_BYTES = 72; // bcrypt reads at most 72 bytes

/** UTF-8 length, like the API's Buffer.byteLength (a lone surrogate counts 3, as it is sent as U+FFFD). */
export function utf8Bytes(text) {
  let bytes = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Problems with the form, by field ({} when it can be sent). Mirrors ChangePasswordRequest. */
export function passwordChangeProblems({ current, next, confirm }) {
  const problems = {};
  if (!current) problems.current = 'Enter the password you sign in with now.';
  if (next.length < PASSWORD_MIN_CHARS) {
    problems.next = `Use at least ${PASSWORD_MIN_CHARS} characters. A short sentence works well.`;
  } else if (utf8Bytes(next) > PASSWORD_MAX_BYTES) {
    problems.next = `That is too long: ${utf8Bytes(next)} of ${PASSWORD_MAX_BYTES} bytes. Accented letters and emoji count as 2 to 4.`;
  } else if (current && next === current) {
    problems.next = 'Pick a password that is different from your current one.';
  }
  if (!problems.next && confirm !== next) problems.confirm = 'This doesn’t match the new password.';
  return problems;
}

const EMPTY_PASSWORDS = { current: '', next: '', confirm: '' };

function ChangePasswordCard({ onDirty }) {
  const [form, setForm] = useState(EMPTY_PASSWORDS);
  useReportDirty(onDirty, 'password', Boolean(form.current || form.next || form.confirm));
  const [problems, setProblems] = useState({});
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const bind = (key) => ({
    value: form[key],
    onChange: (e) => {
      const { value } = e.target;
      setForm((f) => ({ ...f, [key]: value }));
      if (problems[key]) setProblems(({ [key]: _gone, ...rest }) => rest);
    },
    'aria-invalid': problems[key] ? 'true' : undefined,
    'aria-describedby': [problems[key] && `pw-${key}-error`, key === 'next' && 'pw-next-hint'].filter(Boolean).join(' ') || undefined,
    disabled: busy,
  });
  const focus = (key) => requestAnimationFrame(() => document.getElementById(`pw-${key}`)?.focus());

  async function submit(e) {
    e.preventDefault();
    const found = passwordChangeProblems(form);
    setProblems(found);
    const first = ['current', 'next', 'confirm'].find((k) => found[k]);
    if (first) {
      focus(first);
      return;
    }
    setBusy(true);
    try {
      await authApi.changePassword({ currentPassword: form.current, newPassword: form.next });
      setForm(EMPTY_PASSWORDS);
      toast.success('Use your new password the next time you sign in. You stay signed in here.', { title: 'Password changed' });
    } catch (err) {
      if (err?.code === 'INVALID_CURRENT_PASSWORD') {
        // A wrong guess, not a lost session: stay here and point at the field.
        setProblems({ current: 'That isn’t your current password.' });
        focus('current');
      } else if (err?.status === 422 && err.details?.some((d) => d.field === 'newPassword')) {
        setProblems({ next: 'The server refused this password. Use at least 12 characters, different from your current one.' });
        focus('next');
      } else {
        toast.error(err, { title: err?.status === 429 ? 'Too many tries' : 'Your password wasn’t changed' });
      }
    } finally {
      setBusy(false);
    }
  }

  const error = (key) => problems[key] && <span id={`pw-${key}-error`} className="field-error">{problems[key]}</span>;
  return (
    <form className="surface-panel stack" onSubmit={submit} aria-labelledby="pw-title" noValidate>
      <h3 id="pw-title" className="h3-subheading">Change password</h3>
      <div className="field">
        <label htmlFor="pw-current">Current password</label>
        <PasswordInput id="pw-current" toggleLabel="Show current password" autoComplete="current-password" maxLength={128} {...bind('current')} />
        {error('current')}
      </div>
      <div className="password-pair">
        <div className="field">
          <label htmlFor="pw-next">New password</label>
          <PasswordInput id="pw-next" toggleLabel="Show new password" autoComplete="new-password" placeholder="At least 12 characters" {...bind('next')} />
          {error('next')}
          <span id="pw-next-hint" className="caption">Use at least 12 characters. A short sentence works well.</span>
        </div>
        <div className="field">
          <label htmlFor="pw-confirm">Confirm new password</label>
          <PasswordInput id="pw-confirm" toggleLabel="Show confirmed password" autoComplete="new-password" {...bind('confirm')} />
          {error('confirm')}
        </div>
      </div>
      <div><button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Changing…' : 'Change password'}</button></div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Artist details: availability (with the auto-close limit), schedule, selling mode
// ---------------------------------------------------------------------------
function AvailabilityStatus({ state, openCount, cap }) {
  if (state === 'taking') {
    return (
      <div className="availability availability-open" role="status">
        <span className="availability-dot" aria-hidden="true" />
        <div className="stack tight">
          <strong>You’re currently taking commissions</strong>
          {cap !== null && <span className="caption">{openCount} of {cap} open commissions. Closes automatically at {cap}.</span>}
        </div>
      </div>
    );
  }
  if (state === 'at-limit') {
    return (
      <div className="availability availability-paused" role="status">
        <span className="availability-dot" aria-hidden="true" />
        <div className="stack tight">
          <strong>Commissions are paused: you reached your limit</strong>
          <span className="caption">
            {openCount} of {cap} open commissions. They reopen automatically when one is completed or cancelled.
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className="availability availability-closed" role="status">
      <span className="availability-dot" aria-hidden="true" />
      <div className="stack tight">
        <strong>You’re not taking commissions right now</strong>
        <span className="caption">Buyers see your shop as closed until you open it again.</span>
      </div>
    </div>
  );
}

function ArtistSection({ user, profile, onProfileChanged, onRoleChanged, onDirty }) {
  const [open, setOpen] = useState(profile.acceptingCommissions ?? true);
  const savedCap = profile.commissionCap ?? null;
  const [capOn, setCapOn] = useState(savedCap !== null);
  const [capText, setCapText] = useState(String(savedCap ?? 3));
  const [capError, setCapError] = useState('');
  const openCount = profile.openCommissionsCount ?? 0;
  const [updateDays, setUpdateDays] = useState(profile.defaultUpdateDays ?? 7);
  const [graceDays, setGraceDays] = useState(profile.gracePeriodDays ?? 3);
  // Only artist accounts (ARTIST or BOTH) can switch; the API changes the role.
  const canSwitchRole = user.role === 'ARTIST' || user.role === 'BOTH';
  const [sellerOnly, setSellerOnly] = useState(user.role === 'ARTIST');
  const roleChanged = canSwitchRole && sellerOnly !== (user.role === 'ARTIST');
  // Reasons the API refused seller-only (open purchases); shown next to the choice.
  const [sellerOnlyBlocked, setSellerOnlyBlocked] = useState([]);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const cap = capOn ? parseCommissionCap(capText) : null;
  const preview = availabilityOf({ open, cap, openCount });
  const nextCap = capOn ? cap : null;
  const capChanged = capOn ? cap !== savedCap : savedCap !== null;
  const unsaved = open !== profile.acceptingCommissions || capChanged;
  const scheduleChanged = String(updateDays) !== String(profile.defaultUpdateDays ?? 7)
    || String(graceDays) !== String(profile.gracePeriodDays ?? 3);
  const availabilityChanged = open !== (profile.acceptingCommissions ?? true) || capChanged;
  useReportDirty(onDirty, 'artist', availabilityChanged || scheduleChanged || roleChanged);

  async function save(e) {
    e.preventDefault();
    if (capOn && cap === null) {
      setCapError(`Enter a whole number from ${COMMISSION_CAP_MIN} to ${COMMISSION_CAP_MAX}.`);
      document.getElementById('set-cap')?.focus();
      return;
    }
    setBusy(true);
    try {
      await artistsApi.updateProfile(user.id, {
        acceptingCommissions: open,
        defaultUpdateDays: Number(updateDays),
        gracePeriodDays: Number(graceDays),
        ...(capChanged ? { commissionCap: nextCap } : {}),
        ...(roleChanged ? { sellerOnly } : {}),
      });
      forgetArtist(user.id);
      await onProfileChanged();
      if (roleChanged) await onRoleChanged?.();
      toast.success('Saved.');
    } catch (err) {
      const reasons = sellerOnlyBlockReasons(err);
      setSellerOnlyBlocked(reasons);
      if (reasons.length) {
        toast.error(reasons.join(' '), { title: 'You can’t switch to seller-only yet' });
      } else {
        toast.error(err, { title: 'Your settings weren’t saved' });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={save}>
      <section className="surface-panel" aria-labelledby="set-availability-title">
        <h3 id="set-availability-title" className="h3-subheading">Availability</h3>
        <label className="check-label">
          <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} />
          Open for commissions
        </label>
        <AvailabilityStatus state={preview} openCount={openCount} cap={cap} />
        {unsaved && <p className="caption">Preview: this applies when you press Save changes.</p>}

        <div className="auto-close">
          <label className="check-label" htmlFor="set-auto-close">
            <input
              id="set-auto-close"
              type="checkbox"
              role="switch"
              checked={capOn}
              aria-describedby="set-auto-close-hint"
              onChange={(e) => {
                setCapOn(e.target.checked);
                setCapError('');
              }}
            />
            Auto-close commissions at a limit
          </label>
          <p className="caption" id="set-auto-close-hint">
            Closes your commissions once you have this many open at the same time, and reopens them by itself as soon as one
            is completed or cancelled.
          </p>
          {capOn && savedCap === null && openCount > 0 && (
            <div className="alert alert-warning auto-close-warning" role="alert">
              <strong>{AUTO_CLOSE_WARNING}</strong>
              <span className="caption">
                You have {openCount} open {openCount === 1 ? 'commission' : 'commissions'} right now.
              </span>
            </div>
          )}
          {capOn && (
            <div className="field auto-close-limit">
              <label htmlFor="set-cap">{AUTO_CLOSE_QUESTION}</label>
              <input
                id="set-cap"
                className="input"
                type="number"
                inputMode="numeric"
                min={COMMISSION_CAP_MIN}
                max={COMMISSION_CAP_MAX}
                step="1"
                value={capText}
                aria-invalid={capError ? 'true' : undefined}
                aria-describedby={capError ? 'set-cap-error' : 'set-cap-hint'}
                onChange={(e) => {
                  setCapText(e.target.value);
                  setCapError('');
                }}
              />
              {capError
                ? <span id="set-cap-error" className="field-error" role="alert">{capError}</span>
                : <span id="set-cap-hint" className="caption">Open commissions you already have count toward this number.</span>}
            </div>
          )}
        </div>
      </section>

      <section className="surface-panel" aria-labelledby="set-schedule-title">
        <h3 id="set-schedule-title" className="h3-subheading">Schedule</h3>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="set-update">Usual days between updates</label>
            <input id="set-update" className="input" type="number" required min="1" max="90" value={updateDays} onChange={(e) => setUpdateDays(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="set-grace">Grace period in days</label>
            <input id="set-grace" className="input" type="number" required min="0" max="30" value={graceDays} onChange={(e) => setGraceDays(e.target.value)} />
          </div>
        </div>
      </section>

      {canSwitchRole && (
        <section className="surface-panel seller-only-choice" aria-labelledby="set-selling-title">
          <h3 id="set-selling-title" className="h3-subheading">Selling and buying</h3>
          <div className="row nowrap">
            <label className="check-label" htmlFor="set-seller-only">
              <input
                id="set-seller-only"
                type="checkbox"
                checked={sellerOnly}
                onChange={(e) => {
                  setSellerOnly(e.target.checked);
                  setSellerOnlyBlocked([]);
                }}
              />
              Seller-only account (Artist only)
            </label>
            <InfoTip id="set-seller-only-help" text={SELLER_ONLY_HELP} label="About seller-only accounts" />
          </div>
          <p className="caption">
            {sellerOnly
              ? 'This account can’t commission other artists. Orders you already placed can still be finished.'
              : 'This account can sell and commission other artists.'}
            {roleChanged && ' Saved when you press Save changes.'}
          </p>
          {sellerOnlyBlocked.length > 0 && (
            <div className="alert alert-warning seller-only-blocked" role="alert" id="set-seller-only-blocked">
              <strong>You can’t switch to seller-only yet.</strong>
              <ul>
                {sellerOnlyBlocked.map((reason) => <li key={reason}>{reason}</li>)}
              </ul>
              <span className="caption">Your bought orders stay in My Orders either way.</span>
            </div>
          )}
        </section>
      )}

      <div className="row">
        <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</button>
        <a className="btn btn-secondary btn-sm" href={buildHash('profile')}>Edit portfolio and tiers</a>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Notifications: the Crab pop-up switch (badges always show)
// ---------------------------------------------------------------------------
function NotificationSettings({ user }) {
  return (
    <section className="surface-panel stack" aria-labelledby="set-notify-title">
      <h3 id="set-notify-title" className="h3-subheading">Alerts</h3>
      <p className="caption">
        {user.role === 'ADMIN'
          ? 'You are told when a new dispute is opened. Order activity between buyers and artists stays out of your way.'
          : 'You are told about new commission requests, sketch and WIP updates, revision notes and payment milestones.'}
        {' '}The bell in the header always keeps a list, and this browser remembers what you have read.
      </p>
      <CrabAlertsSwitch id="crab-alerts-settings" />
    </section>
  );
}
