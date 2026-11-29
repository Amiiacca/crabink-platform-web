import React, { useState } from 'react';
import { authApi } from '../api/client';
import ErrorBanner from './ErrorBanner';

export default function AuthView({ onAuthSuccess }) {
  const [mode, setMode] = useState('login');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  // Login state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  // Register state
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('CLIENT');

  async function handleLogin(e) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const data = await authApi.login({
        email: loginEmail.trim(),
        password: loginPassword,
      });
      setLoginPassword('');
      onAuthSuccess(data.user);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }

  async function handleRegister(e) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const data = await authApi.register({
        email: email.trim(),
        username: username.trim(),
        displayName: displayName.trim(),
        password,
        role,
      });
      setPassword('');
      onAuthSuccess(data.user);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="card" style={{ maxWidth: 520, margin: '0 auto', width: '100%' }}>
      <div className="card-banner" />
      <div className="card-body">
        <div>
          <h2 className="h2-heading">Welcome to CrabInk</h2>
          <p className="caption">
            Session secured via <code>HttpOnly; SameSite=Strict</code> cookie.
          </p>
        </div>

        <div className="tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login'}
            className={`tab-btn ${mode === 'login' ? 'active' : ''}`}
            onClick={() => { setMode('login'); setError(null); }}
          >
            Sign In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'register'}
            className={`tab-btn ${mode === 'register' ? 'active' : ''}`}
            onClick={() => { setMode('register'); setError(null); }}
          >
            Register
          </button>
        </div>

        <ErrorBanner error={error} onDismiss={() => setError(null)} />

        {mode === 'login' ? (
          <form className="stack" onSubmit={handleLogin}>
            <div className="field">
              <label htmlFor="login-email">Email</label>
              <input
                id="login-email"
                className="input"
                type="email"
                required
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                placeholder="artist@crabink.com"
              />
            </div>

            <div className="field">
              <label htmlFor="login-password">Password</label>
              <input
                id="login-password"
                className="input"
                type="password"
                required
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                placeholder="••••••••••••"
              />
            </div>

            <button className="btn btn-primary" type="submit" disabled={loading}>
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
        ) : (
          <form className="stack" onSubmit={handleRegister}>
            <div className="field">
              <label htmlFor="reg-email">Email</label>
              <input
                id="reg-email"
                className="input"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
              />
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="reg-username">Username</label>
                <input
                  id="reg-username"
                  className="input"
                  type="text"
                  required
                  minLength={3}
                  maxLength={50}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="my_username"
                />
              </div>
              <div className="field">
                <label htmlFor="reg-display">Display Name</label>
                <input
                  id="reg-display"
                  className="input"
                  type="text"
                  required
                  maxLength={100}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Alex Rivera"
                />
              </div>
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="reg-password">Password (min 12 chars)</label>
                <input
                  id="reg-password"
                  className="input"
                  type="password"
                  required
                  minLength={12}
                  maxLength={128}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="At least 12 characters"
                />
              </div>
              <div className="field">
                <label htmlFor="reg-role">Role</label>
                <select
                  id="reg-role"
                  className="select"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                >
                  <option value="CLIENT">CLIENT</option>
                  <option value="ARTIST">ARTIST</option>
                  <option value="BOTH">BOTH</option>
                </select>
              </div>
            </div>

            <button className="btn btn-primary" type="submit" disabled={loading}>
              {loading ? 'Creating account...' : 'Create Account'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
