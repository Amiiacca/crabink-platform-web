import React, { useCallback, useEffect, useRef, useState } from 'react';
import { artistsApi, authApi } from './api/client';
import ApplyView from './components/ApplyView';
import ArtistDetailView from './components/ArtistDetailView';
import AuthView from './components/AuthView';
import CommissionsView from './components/CommissionsView';
import DisputesView from './components/DisputesView';
import Header from './components/Header';
import HomeView from './components/HomeView';
import OrdersView from './components/OrdersView';
import ProfileView from './components/ProfileView';
import SettingsView from './components/SettingsView';
import ThreadsView from './components/ThreadsView';
import { ToastProvider, useToast } from './components/Toast';
import { LightboxProvider } from './components/Lightbox';
import { CrabAlert } from './components/Notifications';
import { loadPrefs, roleLabel } from './lib/identity';
import { NotificationsProvider } from './lib/notifications';
import { installLimitWatcher } from './lib/limitFeedback';
import { navigate, useRoute } from './lib/router';

const NO_PROFILE = { status: 'none' };
const PROTECTED = {
  orders: 'Sign in to see your orders.',
  threads: 'Sign in to see your conversations.',
  profile: 'Sign in to see your profile.',
  settings: 'Sign in to change your settings.',
  apply: 'Sign in or create an account to open your shop.',
  disputes: 'Sign in with an admin account to review disputes.',
};

export default function App() {
  return (
    <ToastProvider>
      <LightboxProvider>
        <CrabInk />
      </LightboxProvider>
    </ToastProvider>
  );
}

function CrabInk() {
  const toast = useToast();
  const route = useRoute();
  const [user, setUser] = useState(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [prefs, setPrefs] = useState({ displayName: '', bio: '', avatar: null });
  const [artistProfile, setArtistProfile] = useState(NO_PROFILE);
  const afterAuth = useRef(null); // hash to return to after signing in
  const [authMode, setAuthMode] = useState(null); // chosen form on protected pages while signed out

  const userId = user?.id;
  // Any non-admin account may have (or create) an artist profile; applying turns a
  // CLIENT into BOTH or ARTIST, and the browser learns the new role via refreshUser.
  const maySell = Boolean(user) && user.role !== 'ADMIN';

  // Every load ends in 'ready', 'none' or 'error' (apiFetch always settles), and
  // only the newest load may set the result: an older, slower answer (another
  // account, or before a save) never overwrites it.
  const profileLoad = useRef(0);
  const loadArtistProfile = useCallback(async () => {
    const load = ++profileLoad.current;
    const settle = (next) => {
      if (load === profileLoad.current) setArtistProfile(next);
    };
    if (!userId || !maySell) {
      settle(NO_PROFILE);
      return;
    }
    try {
      settle({ status: 'ready', profile: await artistsApi.getById(userId) });
    } catch (err) {
      // 404 means "not an artist yet"; anything else must not look like that.
      settle(err?.status === 404 ? NO_PROFILE : { status: 'error', error: err });
    }
  }, [userId, maySell]);

  // Bumped by every session start, so the profile is always (re)loaded after
  // startSession marks it 'loading', even when the account id did not change.
  const [sessionKey, setSessionKey] = useState(0);
  const startSession = useCallback((account) => {
    setPrefs(loadPrefs(account.id));
    setArtistProfile(account.role !== 'ADMIN' ? { status: 'loading' } : NO_PROFILE);
    setUser(account);
    setSessionKey((k) => k + 1);
  }, []);

  /** Re-reads the signed-in account (its role changes when applying or switching seller-only mode). */
  const refreshUser = useCallback(async () => {
    try {
      const res = await authApi.me();
      if (res?.user) setUser(res.user);
    } catch {
      // Keep the current account; the next page load will catch up.
    }
  }, []);

  useEffect(() => {
    let active = true;
    authApi
      .me()
      .then((res) => {
        if (active && res?.user) startSession(res.user);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setCheckingSession(false);
      });
    return () => {
      active = false;
    };
  }, [startSession]);

  useEffect(() => {
    loadArtistProfile();
  }, [loadArtistProfile, sessionKey]);

  // Shake + "Limit of characters reached" for every field with a maxLength.
  useEffect(() => installLimitWatcher(document), []);

  // Opening an order only slides in a drawer, so the orders grid keeps its scroll.
  // Threads likewise keeps its list in place while another conversation opens.
  const pageKey = route.name === 'orders' || route.name === 'threads' ? route.name : `${route.name}/${route.id || ''}`;
  useEffect(() => {
    window.scrollTo?.(0, 0);
  }, [pageKey]);

  const onAuthPage = route.name === 'signin' || route.name === 'signup';

  // Leave the sign-in page once signed in, returning to whatever prompted it.
  useEffect(() => {
    if (!onAuthPage) {
      afterAuth.current = null; // left without signing in
    } else if (user) {
      if (afterAuth.current) window.location.hash = afterAuth.current;
      else navigate('home');
    }
  }, [user, onAuthPage]);

  async function handleLogout() {
    try {
      await authApi.logout();
    } catch (err) {
      // 401 means the session is already gone. Any other failure leaves the cookie
      // alive, so pretending to be logged out would be unsafe on a shared computer.
      if (err.status !== 401) {
        toast.error(err, {
          title: 'You are still logged in',
          message: 'CrabInk could not be reached, so your session is still active. Please try logging out again.',
        });
        return;
      }
    }
    setUser(null);
    setArtistProfile(NO_PROFILE);
    setPrefs({ displayName: '', bio: '', avatar: null });
    setAuthMode(null);
    navigate('home');
  }

  const hasProfile = artistProfile.status === 'ready';
  const identity = user && {
    name: prefs.displayName || user.displayName,
    username: user.username,
    avatar: prefs.avatar,
    bio: (hasProfile ? artistProfile.profile.bio : prefs.bio) || '',
    role: roleLabel(user, hasProfile),
  };

  const authView = (mode, onModeChange, reason) => (
    <main className="main-container">
      <AuthView mode={mode} onModeChange={onModeChange} onAuthSuccess={startSession} reason={reason} />
    </main>
  );
  const waiting = <main className="main-container"><p className="caption">Loading…</p></main>;

  function renderPage() {
    if (PROTECTED[route.name] && !user) {
      return checkingSession ? waiting : authView(
        authMode || (route.name === 'apply' ? 'signup' : 'signin'),
        setAuthMode,
        PROTECTED[route.name],
      );
    }
    switch (route.name) {
      case 'commissions':
        return <CommissionsView params={route.params} />;
      case 'artist':
        return (
          <ArtistDetailView
            key={route.id}
            artistId={route.id}
            tierId={route.params.tier}
            currentUser={user}
            onRequireAuth={(hash) => {
              afterAuth.current = hash;
              navigate('signin');
            }}
          />
        );
      case 'orders':
        return (
          <main className="main-container">
            <OrdersView currentUser={user} initialOrderId={route.id} />
          </main>
        );
      case 'threads':
        return <ThreadsView currentUser={user} orderId={route.id} />;
      case 'disputes':
        return <DisputesView currentUser={user} />;
      case 'profile':
        return (
          <ProfileView
            user={user}
            identity={identity}
            artistProfile={artistProfile}
            onProfileChanged={loadArtistProfile}
          />
        );
      case 'settings':
        // The form starts from saved values, so wait until they are known. The load
        // always settles; if it fails, Settings still opens (artist details are
        // retried in place), and the form restarts once the profile arrives.
        if (artistProfile.status === 'loading') return waiting;
        return (
          <SettingsView
            key={artistProfile.status}
            user={user}
            identity={identity}
            prefs={prefs}
            artistProfile={artistProfile}
            onPrefsChanged={setPrefs}
            onProfileChanged={loadArtistProfile}
            onRoleChanged={refreshUser}
            onUserChanged={setUser}
            section={route.params.section}
          />
        );
      case 'apply':
        return (
          <ApplyView
            user={user}
            artistProfile={artistProfile}
            defaultBio={prefs.bio}
            onProfileChanged={loadArtistProfile}
            onRoleChanged={refreshUser}
          />
        );
      case 'signin':
      case 'signup':
        if (checkingSession || user) return waiting;
        return authView(route.name, (mode) => navigate(mode));
      default:
        return <HomeView />;
    }
  }

  return (
    <NotificationsProvider user={user}>
      <div className="app-shell">
        <Header
          route={route}
          user={user}
          identity={identity}
          checkingSession={checkingSession}
          onLogout={handleLogout}
        />
        {renderPage()}
        <footer className="site-footer">CrabInk. By artists, for artists.</footer>
        {user && <CrabAlert />}
      </div>
    </NotificationsProvider>
  );
}
