import { useEffect, useRef } from 'react';

/** How often an open order checks for news, and how often the order list does. */
export const ORDER_POLL_MS = 4000;
export const ORDER_LIST_POLL_MS = 6000;
/** After a 429 from the API, background refreshes wait this long. */
export const RATE_LIMIT_BACKOFF_MS = 60000;

const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

/**
 * Runs `task` every `interval` ms while the tab is visible, and right away when
 * the window regains focus or the tab becomes visible again. Runs never overlap
 * (the next one is scheduled after the previous finishes), and a 429 from the API
 * pauses refreshes for RATE_LIMIT_BACKOFF_MS, so polling stays well inside the
 * per-user rate limit. Uses the normal session cookie: no new auth, no new routes.
 */
export function usePolling(task, { interval, enabled = true }) {
  const taskRef = useRef(task);
  taskRef.current = task;

  useEffect(() => {
    if (!enabled) return undefined;
    let timer = null;
    let stopped = false;
    let running = false;
    let lastRun = Date.now();
    let pausedUntil = 0;

    const schedule = (ms) => {
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(tick, ms);
    };

    async function tick() {
      if (stopped) return;
      if (running || !isVisible() || Date.now() < pausedUntil) {
        schedule(interval);
        return;
      }
      running = true;
      lastRun = Date.now();
      try {
        await taskRef.current();
      } catch (err) {
        if (err?.status === 429) pausedUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
        // Anything else: keep what is on screen and try again next time.
      } finally {
        running = false;
        schedule(interval);
      }
    }

    // Coming back to the tab or window: check now (but not twice within a second).
    const nudge = () => {
      if (isVisible() && !running && Date.now() - lastRun > 1000) schedule(0);
    };

    schedule(interval);
    window.addEventListener('focus', nudge);
    document.addEventListener('visibilitychange', nudge);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('focus', nudge);
      document.removeEventListener('visibilitychange', nudge);
    };
  }, [interval, enabled]);
}
