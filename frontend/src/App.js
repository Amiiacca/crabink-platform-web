import React, { useEffect, useState } from 'react';
import { authApi } from './api/client';
import AuthView from './components/AuthView';
import ArtistsView from './components/ArtistsView';
import OrdersView from './components/OrdersView';

export default function App() {
  const [user, setUser] = useState(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [activeTab, setActiveTab] = useState('artists');
  const [studioOpen, setStudioOpen] = useState(false);
  const [focusedOrderId, setFocusedOrderId] = useState(null);

  useEffect(() => {
    let active = true;
    authApi
      .me()
      .then((res) => {
        if (active && res?.user) {
          setUser(res.user);
        }
      })
      .catch(() => {
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) setCheckingSession(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleLogout() {
    try {
      await authApi.logout();
    } catch {
      // Clear local session state even if cookie already expired
    } finally {
      setUser(null);
      setStudioOpen(false);
      setFocusedOrderId(null);
      setActiveTab('auth');
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div
            className="brand"
            role="button"
            tabIndex={0}
            onClick={() => {
              setActiveTab('artists');
              setStudioOpen(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                setActiveTab('artists');
                setStudioOpen(false);
              }
            }}
          >
            <span className="brand-mark">C</span>
            <span>CrabInk</span>
          </div>

          <nav className="nav-links" aria-label="Primary navigation">
            <button
              type="button"
              className={`nav-link ${activeTab === 'artists' && !studioOpen ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('artists');
                setStudioOpen(false);
              }}
            >
              Commissions
            </button>
            <button
              type="button"
              className={`nav-link ${activeTab === 'artists' && studioOpen ? 'active' : ''}`}
              onClick={() => {
                if (!user) {
                  setActiveTab('auth');
                } else {
                  setActiveTab('artists');
                  setStudioOpen(true);
                }
              }}
            >
              For Artists
            </button>
            <button
              type="button"
              className={`nav-link ${activeTab === 'orders' ? 'active' : ''}`}
              onClick={() => setActiveTab(user ? 'orders' : 'auth')}
            >
              My Orders
            </button>
          </nav>

          <div className="row">
            {checkingSession ? (
              <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.75)' }}>
                Checking session...
              </span>
            ) : user ? (
              <>
                <span className="chip chip-peach">
                  {user.displayName} ({user.role})
                </span>
                <button
                  type="button"
                  className="nav-link"
                  onClick={handleLogout}
                >
                  Log out
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="nav-link"
                  onClick={() => setActiveTab('auth')}
                >
                  Log in
                </button>
                <button
                  type="button"
                  className="btn btn-pill-coral"
                  onClick={() => setActiveTab('auth')}
                >
                  Sign up
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      {activeTab === 'artists' && (
        <ArtistsView
          currentUser={user}
          studioOpen={studioOpen}
          onToggleStudio={setStudioOpen}
          onRequireAuth={() => setActiveTab('auth')}
          onOrderCreated={(order) => {
            setFocusedOrderId(order.id);
            setActiveTab('orders');
          }}
        />
      )}

      {activeTab === 'auth' && !user && (
        <main className="main-container">
          <AuthView
            onAuthSuccess={(loggedUser) => {
              setUser(loggedUser);
              setActiveTab('artists');
            }}
          />
        </main>
      )}

      {activeTab === 'orders' && (
        <main className="main-container">
          {user ? (
            <OrdersView currentUser={user} initialOrderId={focusedOrderId} />
          ) : (
            <AuthView
              onAuthSuccess={(loggedUser) => {
                setUser(loggedUser);
                setActiveTab('orders');
              }}
            />
          )}
        </main>
      )}
    </div>
  );
}
