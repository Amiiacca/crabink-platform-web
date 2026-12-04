import React, { useState } from 'react';
import { authApi } from '../api/client';
import { buildHash } from '../lib/router';
import { Crab } from './Art';
import LimitNote from './LimitNote';
import PasswordInput from './PasswordInput';
import { useToast } from './Toast';

function Field({ id, label, hint, type, ...input }) {
  const props = { id, className: 'input', required: true, 'aria-describedby': hint ? `${id}-hint` : undefined, ...input };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {type === 'password' ? <PasswordInput {...props} /> : <input type={type} {...props} />}
      {input.maxLength && <LimitNote htmlFor={id} />}
      {hint && <span id={`${id}-hint`} className="caption">{hint}</span>}
    </div>
  );
}

export default function AuthView({ mode, onModeChange, onAuthSuccess, reason }) {
  const [form, setForm] = useState({ email: '', username: '', displayName: '', password: '' });
  const [loading, setLoading] = useState(false);
  const toast = useToast();
  const signingUp = mode === 'signup';

  const bind = (name) => ({
    value: form[name],
    onChange: (e) => setForm((f) => ({ ...f, [name]: e.target.value })),
  });

  function switchMode(next) {
    onModeChange(next);
  }

  async function submit(e) {
    e.preventDefault();
    setLoading(true);
    try {
      const email = form.email.trim();
      const { user } = signingUp
        ? await authApi.register({
          email,
          username: form.username.trim(),
          displayName: form.displayName.trim(),
          password: form.password,
          // No role: new accounts start as CLIENT. Selling is unlocked by applying
          // (POST /api/artists), which makes the account BOTH or seller-only ARTIST.
        })
        : await authApi.login({ email, password: form.password });
      onAuthSuccess(user);
    } catch (err) {
      toast.error(err, { title: signingUp ? 'We couldn’t create your account' : 'We couldn’t sign you in' });
      setLoading(false);
    }
  }

  return (
    <div className="auth-layout">
      <aside className="auth-welcome">
        <Crab size={132} />
        <h2 className="h2-heading">By artists, for artists</h2>
        <p>A safe, cozy space for commissioners and creators: no scams, no disrespect, fair expectations.</p>
      </aside>
      <div className="auth-card">
        <h1 className="h2-heading">{signingUp ? 'Create your account' : 'Welcome back'}</h1>
        {reason && <p className="muted">{reason}</p>}
        <div className="tabs">
          <button type="button" aria-pressed={!signingUp} className={`tab-btn ${signingUp ? '' : 'active'}`} onClick={() => switchMode('signin')}>
            Sign in
          </button>
          <button type="button" aria-pressed={signingUp} className={`tab-btn ${signingUp ? 'active' : ''}`} onClick={() => switchMode('signup')}>
            Sign up
          </button>
        </div>
        <form className="stack" onSubmit={submit}>
          <Field id="auth-email" label="Email" type="email" maxLength={255} autoComplete="email" placeholder="you@example.com" {...bind('email')} />
          {signingUp && (
            <>
              <Field
                id="auth-display"
                label="Display name"
                type="text"
                maxLength={100}
                autoComplete="name"
                placeholder="Cozy Crab"
                hint="The name other people see. Pick one you'll want to keep."
                {...bind('displayName')}
              />
              <Field
                id="auth-username"
                label="Username"
                type="text"
                minLength={3}
                maxLength={50}
                pattern="[a-zA-Z0-9_.\-]+"
                title="Letters, numbers, underscores, dots, and dashes"
                autoComplete="username"
                placeholder="cozy_crab"
                hint="Letters, numbers, underscores, dots, and dashes."
                {...bind('username')}
              />
            </>
          )}
          <Field
            id="auth-password"
            label="Password"
            type="password"
            minLength={signingUp ? 12 : undefined}
            maxLength={128}
            autoComplete={signingUp ? 'new-password' : 'current-password'}
            placeholder={signingUp ? 'At least 12 characters' : 'Your password'}
            hint={signingUp ? 'At least 12 characters. A short sentence works well.' : undefined}
            {...bind('password')}
          />
          <button className="btn btn-primary" type="submit" disabled={loading}>
            {signingUp && (loading ? 'Creating account…' : 'Create account')}
            {!signingUp && (loading ? 'Signing in…' : 'Sign in')}
          </button>
        </form>
        {signingUp && (
          <p className="caption">
            Want to sell art? Create your account first, then{' '}
            <a href={buildHash('apply')}>apply from your profile</a>.
          </p>
        )}
      </div>
    </div>
  );
}
