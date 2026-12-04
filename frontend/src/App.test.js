/*
 * These integration tests deliberately assert things no accessible query can reach:
 * layout classes, scroll positions, element identity across re-renders, <img> sources
 * and the DOM order of cards. They read the DOM directly for that, so the two
 * Testing Library style rules that forbid it are off for this file only.
 */
/* eslint-disable testing-library/no-node-access, testing-library/no-container */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from './App';
import { ApiError, REQUEST_TIMEOUT_MS, apiFetch, resolveApiBaseUrl } from './api/client';
import { dollarsToCents, topUpProblem } from './components/AddFunds';
import { ArtistCard, PortfolioPiece } from './components/Cards';
import { describeTransaction } from './components/FundsPanel';
import { DELETABLE_STATUSES, DISPUTED_DELETE_NOTE, SHELVABLE_STATUSES } from './components/OrdersView';
import { LightboxProvider } from './components/Lightbox';
import { PORTFOLIO_HELP, bodyTooLarge, draftFromShowcase, showcaseFromDraft } from './components/PortfolioEditor';
import { ToastProvider, useToast } from './components/Toast';
import { AUTO_CLOSE_QUESTION, AUTO_CLOSE_WARNING, availabilityOf, parseCommissionCap, passwordChangeProblems } from './components/SettingsView';
import { EMPTY_TIER, draftFromTier, tierProblem } from './components/Tiers';
import { isAtCommissionLimit, isOpenForCommissions } from './lib/availability';
import { checkPrice } from './lib/browse';
import { cardNumberStatus, detectBrand, formatCardNumber, formatExpiry, passesLuhn, toSavedCardPayload, validateCard } from './lib/card';
import { loadPrefs } from './lib/identity';
import { ADMIN_DISPUTE_TITLE, notificationConfig } from './lib/notifications';
import { LIMITS, clampText, countNonSpace, fitNonSpace } from './lib/limits';
import { charsFromKey, wouldOverflow } from './lib/limitFeedback';
import { NOTES_LIMIT } from './components/DisputesView';
import BackToTop, { BACK_TO_TOP_AFTER } from './components/BackToTop';
import * as imagesModule from './lib/images';
import { checkImageFile, isDataImage, loadDeviceDrafts, saveDeviceDrafts, titleFromFileName } from './lib/images';
import { getArtist, getArtists, previewImages, resetArtistCache, shuffled } from './lib/marketplace';
import { refundLines, sellerOnlyBlockReasons } from './lib/orders';
import { parseHash } from './lib/router';
import { ORDER_POLL_MS } from './lib/usePolling';
import { safeHttpUrl, safeImageSrc } from './lib/url';

// The hostile input that URL guards must refuse (a fixture, never navigated to).
// eslint-disable-next-line no-script-url
const SCRIPT_URL = 'javascript:alert(1)';

const USER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'sandy@example.com',
  username: 'sandy',
  displayName: 'Sandy',
  role: 'BOTH',
  isActive: true,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
};
const EMPTY_PAGE = { items: [], pagination: { page: 1, limit: 20, totalItems: 0, totalPages: 0 } };
const fail = (status, code) => ({ status, body: { error: { code, message: code } } });

let calls;
let routes;

beforeEach(() => {
  calls = [];
  routes = {};
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetArtistCache(); // no test inherits cached artists or a 429 pause
  window.location.hash = '';
  window.scrollTo = () => {};
  global.fetch = async (url, options = {}) => {
    const { pathname, search } = new URL(url);
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, pathname, search, body, credentials: options.credentials });
    const key = `${method} ${pathname}`;
    let res = routes[key];
    if (typeof res === 'function') res = res();
    if (!res) {
      if (pathname === '/api/auth/me') res = fail(401, 'UNAUTHORIZED');
      else if (pathname.startsWith('/api/artists/')) res = fail(404, 'NOT_FOUND');
      else res = { status: 200, body: EMPTY_PAGE };
    }
    return {
      status: res.status,
      ok: res.status < 400,
      text: async () => (res.body ? JSON.stringify(res.body) : ''),
      blob: async () => res.blob ?? new Blob([res.body ? JSON.stringify(res.body) : '']),
    };
  };
});

const signedIn = () => {
  routes['GET /api/auth/me'] = { status: 200, body: { user: USER } };
};
const openMenu = async () => userEvent.click(await screen.findByRole('button', { name: /account menu/i }));

test('signed out: home is the landing page, with both searches and no "For Artists"', async () => {
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'By artists, for artists' })).toBeInTheDocument();
  const banner = screen.getByRole('banner');
  expect(within(banner).queryByText(/for artists/i)).not.toBeInTheDocument();
  expect(screen.getAllByRole('search')).toHaveLength(2);
  expect(await within(banner).findByRole('link', { name: 'Sign up' })).toBeInTheDocument();
  expect(calls.every((c) => c.credentials === 'include')).toBe(true);
});

test('signed in: name, role, and log out live in the avatar menu', async () => {
  signedIn();
  render(<App />);
  await screen.findByRole('button', { name: /account menu/i });
  expect(screen.queryByText('Log out')).not.toBeInTheDocument();
  await openMenu();
  expect(screen.getByText('Commissioner')).toBeInTheDocument();
  expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['Profile', 'Settings', 'Log out', 'My Orders']);
  expect(within(screen.getByRole('navigation', { name: 'Primary navigation' })).queryByText('My Orders')).not.toBeInTheDocument();
  userEvent.keyboard('{esc}');
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  await openMenu();
  userEvent.click(screen.getByRole('menuitem', { name: 'My Orders' }));
  expect(await screen.findByRole('heading', { name: 'My Orders' })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/orders');
});

test('a failed logout keeps the session visible; a successful one ends it', async () => {
  signedIn();
  routes['POST /api/auth/logout'] = fail(500, 'INTERNAL_ERROR');
  render(<App />);
  await openMenu();
  userEvent.click(screen.getByRole('menuitem', { name: 'Log out' }));
  expect(await screen.findByText(/still logged in/i)).toBeInTheDocument();
  routes['POST /api/auth/logout'] = { status: 204 };
  await openMenu();
  userEvent.click(screen.getByRole('menuitem', { name: 'Log out' }));
  expect(await screen.findByRole('link', { name: 'Sign up' })).toBeInTheDocument();
});

test('sign up has no role picker and creates a CLIENT account (no role sent)', async () => {
  window.location.hash = '#/signup';
  routes['POST /api/auth/register'] = { status: 201, body: { user: USER } };
  render(<App />);
  userEvent.type(await screen.findByLabelText('Email'), 'sandy@example.com');
  userEvent.type(screen.getByLabelText('Display name'), 'Sandy');
  userEvent.type(screen.getByLabelText('Username'), 'sandy');
  userEvent.type(screen.getByLabelText('Password'), 'a cozy long password');
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(screen.getByText(/no scams, no disrespect/i)).toBeInTheDocument();
  userEvent.click(screen.getByRole('button', { name: 'Create account' }));
  await screen.findByRole('button', { name: /account menu/i });
  expect(calls.find((c) => c.pathname === '/api/auth/register').body).not.toHaveProperty('role');
});

test('a category uses the existing tag and q parameters', async () => {
  window.location.hash = '#/commissions?category=vtuber-models';
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'VTuber Models' })).toBeInTheDocument();
  await screen.findByText(/nothing here yet/i);
  const searches = calls.filter((c) => c.pathname === '/api/artists').map((c) => new URLSearchParams(c.search));
  expect(searches.map((s) => s.get('tag') || s.get('q')).sort()).toEqual(['live2d', 'vtuber', 'vtuber']);
  expect(calls.some((c) => c.pathname === '/api/tiers' && c.search.includes('q=vtuber'))).toBe(true);
});

test('header search works from another page', async () => {
  signedIn();
  window.location.hash = '#/orders';
  render(<App />);
  await screen.findByRole('heading', { name: /orders/i });
  userEvent.type(screen.getByLabelText('Search CrabInk'), 'chibi{enter}');
  expect(await screen.findByRole('heading', { name: 'Results for “chibi”' })).toBeInTheDocument();
});

test('apply: a tier failure after the profile was created retries only the tier', async () => {
  signedIn();
  window.location.hash = '#/apply';
  routes['POST /api/artists'] = { status: 201, body: {} };
  routes['POST /api/tiers'] = fail(500, 'INTERNAL_ERROR');
  render(<App />);
  userEvent.type(await screen.findByLabelText('About you and your art'), 'I paint crabs.');
  userEvent.click(screen.getByRole('button', { name: /next/i }));
  expect(await screen.findByText(/add at least one portfolio piece/i)).toBeInTheDocument();
  userEvent.click(screen.getByRole('button', { name: 'Add a link' }));
  userEvent.type(screen.getByLabelText('Site 1'), 'My site');
  userEvent.type(screen.getByLabelText('Address'), 'https://sandy.example');
  userEvent.click(screen.getByRole('button', { name: /next/i }));
  userEvent.type(await screen.findByLabelText('What are you offering?'), 'Crab portrait');
  userEvent.type(screen.getByLabelText('Medium and format'), 'PNG');
  userEvent.type(screen.getByLabelText(/what's included/i), 'One crab');
  userEvent.type(screen.getByLabelText('Price in dollars'), '19.99');
  userEvent.click(screen.getByRole('button', { name: 'Open my shop' }));
  expect(await screen.findByText(/your portfolio is saved/i)).toBeInTheDocument();

  routes['POST /api/tiers'] = { status: 201, body: {} };
  await waitFor(() => expect(screen.getByRole('button', { name: 'Open my shop' })).toBeEnabled());
  userEvent.click(screen.getByRole('button', { name: 'Open my shop' }));
  expect(await screen.findByRole('heading', { name: 'Your shop is open' })).toBeInTheDocument();
  expect(calls.filter((c) => c.method === 'POST' && c.pathname === '/api/artists')).toHaveLength(1);
  expect(calls.filter((c) => c.method === 'POST' && c.pathname === '/api/tiers').pop().body.basePriceCents).toBe(1999);
});

test('settings saves the display name to the account and the picture on this device', async () => {
  signedIn();
  routes['PATCH /api/auth/me'] = () => ({ status: 200, body: { user: { ...USER, displayName: calls.at(-1).body.displayName } } });
  window.location.hash = '#/settings';
  render(<App />);
  const name = await screen.findByLabelText('Display name');
  expect(screen.getByLabelText('Username')).toHaveValue('@sandy');
  expect(screen.getByLabelText('Username')).toHaveAttribute('readonly');
  expect(screen.getByLabelText('Email')).toHaveValue('sandy@example.com');
  expect(screen.getByLabelText('Email')).toHaveAttribute('readonly');
  userEvent.clear(name);
  userEvent.type(name, '  Captain Claw ');
  userEvent.click(screen.getByRole('button', { name: 'Moss crab' }));
  userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByText('Saved.')).toBeInTheDocument();
  const writes = calls.filter((c) => c.method !== 'GET');
  expect(writes.map((c) => `${c.method} ${c.pathname}`)).toEqual(['PATCH /api/auth/me']);
  expect(writes[0].body).toEqual({ displayName: 'Captain Claw' }); // only the name: username and email are read-only
  expect(loadPrefs(USER.id)).toEqual({ displayName: '', bio: '', avatar: { kind: 'preset', value: 'moss' } });
  expect(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByText('Captain Claw')).toBeInTheDocument();

  // Saving again with the same name sends nothing.
  userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(screen.getAllByText('Saved.').length).toBeGreaterThan(0));
  expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(1);
});

test('editing a portfolio never drops existing pieces or hidden fields', () => {
  const showcase = {
    mediums: ['ink'],
    tags: ['vtuber', 'fantasy'],
    socialLinks: [],
    portfolioSamples: [
      { _id: 'a', title: 'One', imageUrl: 'https://x.example/1.png', medium: 'ink', tags: ['t'], createdYear: 2024 },
      { _id: 'b', title: 'Two', imageUrl: 'https://x.example/2.png', medium: 'ink', thumbnailUrl: null },
    ],
  };
  const out = showcaseFromDraft(draftFromShowcase(showcase));
  expect(out.portfolioSamples).toHaveLength(2);
  expect(out.portfolioSamples[0]).toEqual(showcase.portfolioSamples[0]);
  expect(out.tags).toEqual(['vtuber', 'fantasy']);
});

test('unsafe ids, URLs, and stored avatars are rejected', () => {
  expect(parseHash('#/orders/..%2Fauth')).toMatchObject({ name: 'orders', id: null });
  // eslint-disable-next-line no-script-url
  expect(safeHttpUrl(SCRIPT_URL)).toBeNull();
  window.localStorage.setItem(
    `crabink:profile:${USER.id}`,
    JSON.stringify({ avatar: { kind: 'upload', value: 'data:image/svg+xml;base64,AAAA' } }),
  );
  expect(loadPrefs(USER.id).avatar).toBeNull();
});

// ---------------------------------------------------------------------------
// Orders: checkout, progress board, disputes
// ---------------------------------------------------------------------------
const ORDER_ID = '22222222-2222-4222-8222-222222222222';
const ARTIST_ID = '33333333-3333-4333-8333-333333333333';

function order(overrides = {}) {
  return {
    id: ORDER_ID,
    clientId: USER.id,
    artistId: ARTIST_ID,
    tierId: '44444444-4444-4444-8444-444444444444',
    briefSummary: 'A cozy crab drinking tea by the sea.',
    agreedPriceCents: 5000,
    depositAmountCents: 2500,
    finalAmountCents: 2500,
    estimatedTurnaroundDays: 14,
    updateIntervalDays: 7,
    maxRevisionsAllowed: 3,
    status: 'PENDING_DEPOSIT',
    depositPaid: false,
    finalPaid: false,
    sketchApproved: false,
    revisionsUsed: 0,
    nextUpdateDueAt: null,
    targetCompletionAt: null,
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
    deliverable: null,
    updatesCount: 0,
    hasActiveDispute: false,
    ...overrides,
  };
}

/** The artist's initial sketch: sketch-first orders can only be paid once one exists. */
const SKETCH_UPDATE = {
  id: '66666666-6666-4666-8666-666666666666',
  orderId: ORDER_ID,
  authorId: ARTIST_ID,
  updateType: 'SKETCH',
  notes: 'Initial sketch',
  previewAssetUrl: null,
  referenceImages: [],
  createdAt: '2026-11-21T00:00:00.000Z',
};

function serveOrder(getOrder, updates = [SKETCH_UPDATE]) {
  routes['GET /api/orders'] = () => ({ status: 200, body: { ...EMPTY_PAGE, items: [getOrder()] } });
  routes[`GET /api/orders/${ORDER_ID}`] = () => ({ status: 200, body: getOrder() });
  routes[`GET /api/orders/${ORDER_ID}/updates`] = () => ({
    status: 200,
    body: { orderId: ORDER_ID, items: updates, pagination: { ...EMPTY_PAGE.pagination, totalItems: updates.length, totalPages: updates.length ? 1 : 0 } },
  });
  routes[`GET /api/orders/${ORDER_ID}/dispute`] = { status: 200, body: { orderId: ORDER_ID, items: [] } };
}

const openCheckout = async () => {
  userEvent.click(await screen.findByRole('button', { name: 'Pay Deposit (50%)' }));
  // Wait for the saved-card list so later typing is not interrupted by it.
  await waitFor(() => expect(screen.getByRole('form', { name: 'Payment details' })).not.toHaveAttribute('aria-busy'));
};

test('deposit checkout validates the card and sends only a generated reference', async () => {
  signedIn();
  let current = order();
  serveOrder(() => current);
  routes[`POST /api/orders/${ORDER_ID}/pay-deposit`] = () => {
    current = order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true });
    return { status: 200, body: current };
  };
  window.location.hash = `#/orders/${ORDER_ID}`;
  render(<App />);

  await openCheckout();
  const dialog = screen.getByRole('dialog', { name: 'Checkout' });
  expect(within(dialog).getByText('50% Initial Deposit')).toBeInTheDocument();
  expect(within(dialog).getByText(/no real money moves/i)).toBeInTheDocument();
  expect(within(dialog).getByRole('radio', { name: 'Debit card' })).toBeInTheDocument();

  userEvent.click(within(dialog).getByRole('button', { name: 'Confirm & Pay $25.00' }));
  expect(within(dialog).getByText('Enter the name shown on the card.')).toBeInTheDocument();
  expect(calls.some((c) => c.pathname.endsWith('/pay-deposit'))).toBe(false);

  userEvent.type(within(dialog).getByLabelText('Cardholder name'), 'Sandy Shores');
  userEvent.type(within(dialog).getByLabelText('Card number'), '4242424242424241');
  expect(within(dialog).getByLabelText('Card number')).toHaveValue('4242 4242 4242 4241');
  userEvent.type(within(dialog).getByLabelText('Expiration date (MM/YY)'), '1239');
  userEvent.type(within(dialog).getByLabelText('CVV'), '123');
  userEvent.click(within(dialog).getByRole('button', { name: 'Confirm & Pay $25.00' }));
  expect(within(dialog).getByText(/does not look right/i)).toBeInTheDocument();

  userEvent.clear(within(dialog).getByLabelText('Card number'));
  userEvent.type(within(dialog).getByLabelText('Card number'), '4242424242424242');
  userEvent.click(within(dialog).getByRole('button', { name: 'Confirm & Pay $25.00' }));

  expect(await screen.findByText('Deposit received, thank you!')).toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: 'Checkout' })).not.toBeInTheDocument();
  const pay = calls.find((c) => c.pathname === `/api/orders/${ORDER_ID}/pay-deposit`);
  expect(Object.keys(pay.body).sort()).toEqual(['idempotencyKey', 'paymentReference']);
  expect(pay.body.paymentReference).toMatch(/^CRAB-DEMO-DEP-[A-Z0-9]{8}$/);
  expect(JSON.stringify(calls)).not.toContain('4242');
});

test('clients get a feedback box with their revision count, not raw update types', async () => {
  signedIn();
  serveOrder(() => order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }));
  window.location.hash = `#/orders/${ORDER_ID}`;
  render(<App />);
  expect(await screen.findByText('Send Revision / Feedback Note')).toBeInTheDocument();
  expect(screen.getAllByText('0 / 3 revisions used')).toHaveLength(2); // pinned brief and feedback box
  expect(within(screen.getByRole('region', { name: 'Commission' })).getByText('A cozy crab drinking tea by the sea.')).toBeInTheDocument();
  expect(screen.queryByText(/REVISION_NOTE|Preview Asset URL/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/what are you sharing/i)).not.toBeInTheDocument();

  routes[`POST /api/orders/${ORDER_ID}/updates`] = { status: 201, body: {} };
  userEvent.type(screen.getByLabelText('What would you like changed?'), 'Warmer background, please.');
  userEvent.click(screen.getByRole('button', { name: 'Send note (uses 1 of 3 left)' }));
  await screen.findByText('Your note was sent to the artist.');
  const sent = calls.find((c) => c.method === 'POST' && c.pathname.endsWith('/updates'));
  expect(sent.body).toEqual({ updateType: 'REVISION_NOTE', notes: 'Warmer background, please.' });
});

test('the dispute form stays hidden until "Need help?" is chosen', async () => {
  signedIn();
  serveOrder(() => order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }));
  window.location.hash = `#/orders/${ORDER_ID}`;
  render(<App />);
  const helpButton = await screen.findByRole('button', { name: 'Need help? Open a Dispute' });
  expect(screen.queryByLabelText('What went wrong?')).not.toBeInTheDocument();
  expect(screen.queryByText(/\/dispute/)).not.toBeInTheDocument();

  userEvent.click(helpButton);
  expect(screen.getByLabelText('What went wrong?')).toBeInTheDocument();
  userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByLabelText('What went wrong?')).not.toBeInTheDocument();

  routes[`POST /api/orders/${ORDER_ID}/dispute`] = { status: 201, body: {} };
  userEvent.click(screen.getByRole('button', { name: 'Need help? Open a Dispute' }));
  userEvent.type(screen.getByLabelText('Details'), 'The update deadline passed a week ago.');
  userEvent.click(screen.getByRole('button', { name: 'Submit Dispute' }));
  expect(await screen.findByText('Your dispute is open. The order is paused while the Crab Court checks the dispute.')).toBeInTheDocument();
  expect(calls.find((c) => c.method === 'POST' && c.pathname.endsWith('/dispute')).body)
    .toEqual({ reasonCode: 'QUALITY_MISMATCH', details: 'The update deadline passed a week ago.' });
});

test('an existing dispute shows its status instead of the button', async () => {
  signedIn();
  serveOrder(() => order({ status: 'DISPUTED', depositPaid: true, hasActiveDispute: true }));
  routes[`GET /api/orders/${ORDER_ID}/dispute`] = {
    status: 200,
    body: {
      orderId: ORDER_ID,
      items: [{
        id: '55555555-5555-4555-8555-555555555555',
        orderId: ORDER_ID,
        openedByUserId: USER.id,
        reasonCode: 'MISSED_UPDATE_DEADLINE',
        details: 'No update for three weeks.',
        resolutionStatus: 'UNDER_REVIEW',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-26T00:00:00.000Z',
      }],
    },
  };
  window.location.hash = `#/orders/${ORDER_ID}`;
  render(<App />);
  expect(await screen.findByText('An update deadline was missed')).toBeInTheDocument();
  expect(screen.getByText('The Crab Court is reviewing it')).toBeInTheDocument();
  expect(screen.getByText('The Crab Court is reviewing the dispute')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /open a dispute/i })).not.toBeInTheDocument();
});

test('card helpers format and validate', () => {
  expect(formatCardNumber('4242-4242 4242424299')).toBe('4242 4242 4242 4242');
  expect(formatExpiry('7')).toBe('07');
  expect(formatExpiry('1229')).toBe('12/29');
  const now = new Date(2026, 11, 15, 12);
  const good = { name: 'Sandy', number: '4242 4242 4242 4242', expiry: '12/26', cvv: '123' };
  expect(validateCard(good, now)).toEqual({});
  expect(validateCard({ ...good, expiry: '11/26' }, now)).toHaveProperty('expiry', 'This card has expired.');
  expect(validateCard({ ...good, expiry: '13/27' }, now)).toHaveProperty('expiry');
  expect(validateCard({ ...good, cvv: '12' }, now)).toHaveProperty('cvv');
});

// ---------------------------------------------------------------------------
// Saved payment methods + Luhn feedback in checkout
// ---------------------------------------------------------------------------
describe('saved payment methods', () => {
  const SAVED = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    cardType: 'CREDIT',
    brand: 'VISA',
    last4: '4242',
    expMonth: 12,
    expYear: 2099,
    cardholderName: 'Sandy Shores',
    paymentRef: `pm_${'a'.repeat(32)}`,
    createdAt: '2026-11-01T00:00:00.000Z',
  };
  const EXPIRED = { ...SAVED, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', brand: 'MASTERCARD', last4: '4444', expMonth: 1, expYear: 2020, paymentRef: `pm_${'b'.repeat(32)}` };

  function openDepositCheckout() {
    signedIn();
    let current = order();
    serveOrder(() => current);
    routes[`POST /api/orders/${ORDER_ID}/pay-deposit`] = () => {
      current = order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true });
      return { status: 200, body: current };
    };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
  }
  const dialog = () => screen.getByRole('dialog', { name: 'Checkout' });
  const payCall = () => calls.find((c) => c.pathname === `/api/orders/${ORDER_ID}/pay-deposit`);

  test('card helpers: brands, Amex format, metadata-only save payload, Luhn-valid demo numbers', () => {
    expect(detectBrand('4242')).toBe('VISA');
    expect(detectBrand('5555 5555')).toBe('MASTERCARD');
    expect(detectBrand('2223 0031')).toBe('MASTERCARD');
    expect(detectBrand('3782')).toBe('AMEX');
    expect(detectBrand('6011')).toBe('DISCOVER');
    expect(detectBrand('9999')).toBe('OTHER');
    expect(formatCardNumber('378282246310005')).toBe('3782 822463 10005');
    // Non-real numbers that pass Luhn are fine for the demo.
    for (const n of ['4242424242424242', '4000056655665556', '5555555555554444', '378282246310005', '6011111111111117']) {
      expect(passesLuhn(n)).toBe(true);
      expect(cardNumberStatus(formatCardNumber(n)).state).toBe('valid');
    }
    expect(cardNumberStatus('4242 4242 4242 4241')).toMatchObject({ state: 'invalid', message: expect.stringMatching(/does not look right/) });
    expect(cardNumberStatus('4242 42').state).toBe('typing');
    const amex = { name: 'Sandy', number: '3782 822463 10005', expiry: '12/30', cvv: '123' };
    expect(validateCard(amex, new Date(2026, 11, 3))).toHaveProperty('cvv', 'The 4 digits on the front of the card.');
    expect(validateCard({ ...amex, cvv: '1234' }, new Date(2026, 11, 3))).toEqual({});

    const payload = toSavedCardPayload({ name: ' Sandy Shores ', number: '4242 4242 4242 4242', expiry: '08/29', cvv: '123' }, 'debit');
    expect(payload).toEqual({ cardType: 'DEBIT', brand: 'VISA', last4: '4242', expMonth: 8, expYear: 2029, cardholderName: 'Sandy Shores' });
    expect(JSON.stringify(payload)).not.toMatch(/4242424242424242|4242 4242|123/);
  });

  test('typing a card number gives live Luhn feedback before submitting', async () => {
    openDepositCheckout();
    await openCheckout();
    const number = within(dialog()).getByLabelText('Card number');
    userEvent.type(number, '4242424242424241');
    expect(within(dialog()).getByText(/does not look right/i)).toBeInTheDocument();
    expect(number).toHaveAttribute('aria-invalid', 'true');
    userEvent.clear(number);
    userEvent.type(number, '4242424242424242');
    expect(within(dialog()).getByText('Visa number looks good.')).toBeInTheDocument();
    expect(within(dialog()).getByText('Visa')).toBeInTheDocument();
    expect(number).not.toHaveAttribute('aria-invalid');
    expect(number).toHaveAccessibleDescription('Visa number looks good.');
  });

  test('a saved card is preselected; paying sends its id and no card details; expired cards cannot be chosen', async () => {
    routes['GET /api/payment-methods'] = { status: 200, body: { data: [SAVED, EXPIRED] } };
    openDepositCheckout();
    await openCheckout();
    const saved = await within(dialog()).findByRole('radio', { name: /Visa •••• 4242/ });
    await waitFor(() => expect(saved).toBeChecked());
    expect(within(dialog()).getByRole('radio', { name: /Mastercard •••• 4444.*Expired/ })).toBeDisabled();
    expect(within(dialog()).queryByLabelText('Card number')).not.toBeInTheDocument();
    expect(within(dialog()).getByText(/Paying with your saved Visa •••• 4242/)).toBeInTheDocument();

    userEvent.click(within(dialog()).getByRole('button', { name: 'Confirm & Pay $25.00' }));
    expect(await screen.findByText('Deposit received, thank you!')).toBeInTheDocument();
    expect(Object.keys(payCall().body).sort()).toEqual(['idempotencyKey', 'paymentReference', 'savedPaymentMethodId']);
    expect(payCall().body.savedPaymentMethodId).toBe(SAVED.id);
  });

  test('"Use a new card" brings back the form; removing a saved card confirms with a toast', async () => {
    routes['GET /api/payment-methods'] = { status: 200, body: { data: [SAVED] } };
    routes[`DELETE /api/payment-methods/${SAVED.id}`] = { status: 204 };
    openDepositCheckout();
    await openCheckout();
    await waitFor(() => expect(within(dialog()).getByRole('radio', { name: /Visa •••• 4242/ })).toBeChecked());

    userEvent.click(within(dialog()).getByRole('radio', { name: 'Use a new card' }));
    expect(within(dialog()).getByLabelText('Card number')).toBeInTheDocument();
    userEvent.click(within(dialog()).getByRole('radio', { name: /Visa •••• 4242/ }));

    userEvent.click(within(dialog()).getByRole('button', { name: 'Remove Visa •••• 4242' }));
    expect(await screen.findByText('Card removed')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'DELETE' && c.pathname === `/api/payment-methods/${SAVED.id}`)).toBe(true);
    expect(within(dialog()).queryByRole('radio', { name: /Visa •••• 4242/ })).not.toBeInTheDocument();
    expect(within(dialog()).getByLabelText('Card number')).toBeInTheDocument(); // back to a new card
  });

  test('"Save this card" stores only metadata, then pays with the saved id; the number and CVV never leave the browser', async () => {
    const created = { ...SAVED, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', cardType: 'DEBIT', last4: '5556' };
    routes['POST /api/payment-methods'] = { status: 201, body: created };
    openDepositCheckout();
    await openCheckout();
    userEvent.click(within(dialog()).getByRole('radio', { name: 'Debit card' }));
    userEvent.type(within(dialog()).getByLabelText('Cardholder name'), 'Sandy Shores');
    userEvent.type(within(dialog()).getByLabelText('Card number'), '4000056655665556');
    userEvent.type(within(dialog()).getByLabelText('Expiration date (MM/YY)'), '0830');
    userEvent.type(within(dialog()).getByLabelText('CVV'), '987');
    userEvent.click(within(dialog()).getByRole('checkbox', { name: 'Save this card for next time' }));
    expect(within(dialog()).getByText(/Never the full number or CVV/)).toBeInTheDocument();
    userEvent.click(within(dialog()).getByRole('button', { name: 'Confirm & Pay $25.00' }));

    expect(await screen.findByText('Card saved')).toBeInTheDocument();
    expect(await screen.findByText('Deposit received, thank you!')).toBeInTheDocument();
    const save = calls.find((c) => c.method === 'POST' && c.pathname === '/api/payment-methods');
    expect(save.body).toEqual({ cardType: 'DEBIT', brand: 'VISA', last4: '5556', expMonth: 8, expYear: 2030, cardholderName: 'Sandy Shores' });
    expect(payCall().body.savedPaymentMethodId).toBe(created.id);
    const sent = JSON.stringify(calls);
    expect(sent).not.toContain('4000056655665556');
    expect(sent).not.toContain('4000 0566');
    for (const c of calls) {
      const body = JSON.stringify(c.body ?? {});
      expect(body).not.toMatch(/cvv|cvc|cardNumber|"number"/i);
      expect(Object.values(c.body ?? {})).not.toContain('987');
    }
  });

  test('if saving fails the payment still goes through with the card as entered', async () => {
    routes['POST /api/payment-methods'] = fail(409, 'CONFLICT');
    openDepositCheckout();
    await openCheckout();
    userEvent.click(within(dialog()).getByRole('button', { name: 'Use the test card' }));
    userEvent.click(within(dialog()).getByRole('checkbox', { name: 'Save this card for next time' }));
    userEvent.click(within(dialog()).getByRole('button', { name: 'Confirm & Pay $25.00' }));
    expect(await screen.findByText('Card not saved')).toBeInTheDocument();
    expect(await screen.findByText('Deposit received, thank you!')).toBeInTheDocument();
    expect(Object.keys(payCall().body).sort()).toEqual(['idempotencyKey', 'paymentReference']);
  });
});

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------
function ToastButtons() {
  const toast = useToast();
  return (
    <>
      <button type="button" onClick={() => toast.success('Saved your crab.', { title: 'Done' })}>ok</button>
      <button type="button" onClick={() => toast.error(new ApiError(409, 'CONFLICT', 'Already paid.'))}>bad</button>
    </>
  );
}

describe('toasts', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    act(() => jest.runOnlyPendingTimers());
    jest.useRealTimers();
  });
  const renderToasts = () => render(<ToastProvider><ToastButtons /></ToastProvider>);
  const advance = (ms) => act(() => jest.advanceTimersByTime(ms));

  test('auto-dismiss pauses on hover and slides out before unmounting', () => {
    renderToasts();
    fireEvent.click(screen.getByRole('button', { name: 'ok' }));
    const toast = screen.getByRole('status');
    expect(toast).toHaveTextContent('DoneSaved your crab.');
    expect(within(screen.getByRole('region', { name: 'Notifications' })).getByRole('status')).toBe(toast);

    advance(2000);
    fireEvent.mouseEnter(toast);
    advance(20000); // paused: still here
    expect(screen.getByText('Saved your crab.')).toBeInTheDocument();
    fireEvent.mouseLeave(toast);
    advance(2999);
    expect(toast.parentElement).not.toHaveClass('leaving');
    advance(2);
    expect(toast.parentElement).toHaveClass('leaving'); // sliding out, still mounted
    expect(screen.getByText('Saved your crab.')).toBeInTheDocument();
    advance(400);
    expect(screen.queryByText('Saved your crab.')).not.toBeInTheDocument();
  });

  test('errors are alerts with a friendly title, and × dismisses', () => {
    renderToasts();
    fireEvent.click(screen.getByRole('button', { name: 'bad' }));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('That didn’t go through');
    expect(alert).toHaveTextContent('Already paid.');
    expect(alert).toHaveTextContent('Error 409 · CONFLICT');
    expect(alert).toHaveClass('toast-error');
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss notification' }));
    expect(alert.parentElement).toHaveClass('leaving');
    advance(400);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('stacks newest last and keeps at most four', () => {
    renderToasts();
    for (let i = 0; i < 6; i += 1) fireEvent.click(screen.getByRole('button', { name: i % 2 ? 'bad' : 'ok' }));
    advance(400);
    const region = screen.getByRole('region', { name: 'Notifications' });
    expect(region.querySelectorAll('.toast')).toHaveLength(4);
    expect(region.lastElementChild.querySelector('.toast')).toHaveClass('toast-error');
  });
});

test('a toast survives navigation: requesting a commission confirms on the orders page', async () => {
  signedIn();
  const ARTIST = '66666666-6666-4666-8666-666666666666';
  const TIER = '77777777-7777-4777-8777-777777777777';
  routes[`GET /api/artists/${ARTIST}`] = {
    status: 200,
    body: {
      userId: ARTIST, username: 'coral', displayName: 'Coral', bio: '', acceptingCommissions: true,
      defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, showcase: null,
      tiers: [{ id: TIER, artistId: ARTIST, title: 'Crab Portrait', description: 'A portrait.', mediumSummary: 'Digital', basePriceCents: 5000, estimatedTurnaroundDays: 14, updateIntervalDays: 7, maxRevisions: 2, isActive: true }],
      createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
    },
  };
  routes['POST /api/orders'] = { status: 201, body: { id: ORDER_ID } };
  window.location.hash = `#/artist/${ARTIST}?tier=${TIER}`;
  render(<App />);
  userEvent.type(await screen.findByLabelText("Tell Coral about your idea"), 'A crab with a tiny umbrella, please.');
  userEvent.click(within(screen.getByLabelText("Tell Coral about your idea").closest("form")).getByRole('button', { name: 'Create order' }));
  expect(await screen.findByText('Commission requested!')).toBeInTheDocument();
  await waitFor(() => expect(window.location.hash).toBe(`#/orders/${ORDER_ID}`));
  expect(screen.getByText('Commission requested!')).toBeInTheDocument();
});

// ---------------------------------------------------------------------------
// Order drawer
// ---------------------------------------------------------------------------
describe('order drawer', () => {
  const openFromCard = async () => {
    signedIn();
    serveOrder(() => order());
    window.location.hash = '#/orders';
    render(<App />);
    const openButton = await screen.findByRole('button', { name: 'Open order' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); // grid only by default
    userEvent.click(openButton);
    const drawer = await screen.findByRole('dialog', { name: /order details/i });
    await within(drawer).findByText('The brief');
    expect(window.location.hash).toBe(`#/orders/${ORDER_ID}`);
    expect(screen.getByRole('button', { name: 'Viewing' })).toBeInTheDocument();
    await waitFor(() => expect(drawer.parentElement).toHaveClass('open'));
    return drawer;
  };
  const expectClosed = async (drawer) => {
    await waitFor(() => expect(window.location.hash).toBe('#/orders'));
    await waitFor(() => expect(drawer.parentElement).not.toHaveClass('open')); // sliding out
    expect(drawer).toBeInTheDocument(); // still mounted until the slide finishes
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Open order' })).toBeInTheDocument();
  };

  test('opens from a card and Escape slides it out', async () => {
    const drawer = await openFromCard();
    userEvent.keyboard('{esc}');
    await expectClosed(drawer);
  });

  test('the backdrop and the × button both close it', async () => {
    let drawer = await openFromCard();
    fireEvent.mouseDown(document.querySelector('.drawer-backdrop'));
    await expectClosed(drawer);

    userEvent.click(screen.getByRole('button', { name: 'Open order' }));
    drawer = await screen.findByRole('dialog', { name: /order details/i });
    userEvent.click(await within(drawer).findByRole('button', { name: 'Close details' }));
    await expectClosed(drawer);
  });

  test('Escape in checkout closes only the checkout', async () => {
    const drawer = await openFromCard();
    userEvent.click(within(drawer).getByRole('button', { name: 'Pay Deposit (50%)' }));
    const checkout = screen.getByRole('dialog', { name: 'Checkout' });
    fireEvent.keyDown(within(checkout).getByLabelText('Cardholder name'), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Checkout' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /order details/i })).toBeInTheDocument();
    expect(window.location.hash).toBe(`#/orders/${ORDER_ID}`);
  });
});

// ---------------------------------------------------------------------------
// Home: category strip and discovery shelves
// ---------------------------------------------------------------------------
describe('home discovery', () => {
  const NAMES = ['Ari', 'Bo', 'Cy', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo'];
  const artistId = (i) => `${String(i).padStart(8, 'a')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
  const pool = NAMES.map((name, i) => ({
    userId: artistId(i),
    username: name.toLowerCase(),
    displayName: name,
    bio: `${name} paints crabs.`,
    acceptingCommissions: i !== 0, // Ari has the most commissions but is closed
    defaultUpdateDays: 7,
    gracePeriodDays: 3,
    completedOrdersCount: [50, 3, 9, 0, 1, 0, 2, 0, 7, 4][i],
    portfolioDocId: null,
    startingPriceCents: 2500,
  }));

  beforeEach(() => {
    routes['GET /api/artists'] = { status: 200, body: { items: pool, pagination: { page: 1, limit: 100, totalItems: pool.length, totalPages: 1 } } };
    pool.forEach((a, i) => {
      routes[`GET /api/artists/${a.userId}`] = {
        status: 200,
        body: { ...a, showcase: null, tiers: [], createdAt: new Date(Date.UTC(2026, 10, 1 + i)).toISOString(), updatedAt: '2026-11-20T00:00:00.000Z' },
      };
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const shelf = (name) => screen.getByRole('heading', { name }).closest('section');
  const namesIn = (section) => [...section.querySelectorAll('.disc-name')].map((el) => el.textContent);

  test('a compact category strip links to Commissions instead of the full wall', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: 'Featured artists' });
    expect(document.querySelector('.category-grid')).toBeNull();
    const strip = screen.getByRole('list', { name: 'Featured categories' });
    expect(within(strip).getAllByRole('link').length).toBeLessThan(10);
    expect(within(strip).getByRole('link', { name: 'VTuber Models' })).toHaveAttribute('href', '#/commissions?category=vtuber-models');
    expect(screen.getByRole('link', { name: 'All categories' })).toHaveAttribute('href', '#/commissions');
  });

  test('the full category grid stays on Commissions', async () => {
    window.location.hash = '#/commissions';
    render(<App />);
    await screen.findByRole('heading', { name: 'All commissions' });
    expect(document.querySelectorAll('.category-grid .category-card')).toHaveLength(10);
  });

  test('rows rank by commissions (open first) and by join date, all with the same card', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: 'Most commissioned' });
    expect(namesIn(shelf('Most commissioned'))).toEqual(['Cy', 'Ivy', 'Jo', 'Bo', 'Gus', 'Eli', 'Dee', 'Fay', 'Hal', 'Ari']);
    expect(within(shelf('Most commissioned')).getByText('#1')).toHaveClass('disc-pill', 'gold');
    expect(within(shelf('Most commissioned')).getByText('#4')).toHaveClass('disc-pill', 'rank');
    // Latest: details give join dates; Jo joined last, Ari first.
    await waitFor(() => expect(namesIn(shelf('Latest artists'))).toHaveLength(10));
    expect(namesIn(shelf('Latest artists'))).toEqual([...NAMES].reverse());
    expect(namesIn(shelf('Random picks'))).toHaveLength(10);
    // Every row is a carousel of the same card: artwork, avatar, handle, status and price.
    ['Featured artists', 'Most commissioned', 'Latest artists', 'Random picks'].forEach((name) => {
      const row = shelf(name);
      expect(row.querySelector('.carousel-track')).toBeInTheDocument();
      const cards = row.querySelectorAll('.disc-item > a.disc-card');
      expect(cards).toHaveLength(10);
      cards.forEach((card) => {
        ['.disc-media .art-preview', '.avatar', '.disc-handle', '.disc-status', '.vgen-price'].forEach((sel) => {
          expect(card.querySelector(sel)).toBeInTheDocument();
        });
      });
    });
  });

  test('each row shows at most 20 artists', async () => {
    const big = Array.from({ length: 30 }, (_, i) => ({
      ...pool[i % pool.length],
      userId: `${String(i).padStart(8, 'b')}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
      username: `artist${i}`,
      displayName: `Artist ${i}`,
    }));
    routes['GET /api/artists'] = { status: 200, body: { items: big, pagination: { page: 1, limit: 100, totalItems: 30, totalPages: 1 } } };
    big.forEach((a, i) => {
      routes[`GET /api/artists/${a.userId}`] = { status: 200, body: { ...a, showcase: null, tiers: [], createdAt: new Date(Date.UTC(2026, 9, 1 + i)).toISOString(), updatedAt: '2026-11-20T00:00:00.000Z' } };
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Most commissioned' });
    await waitFor(() => expect(namesIn(shelf('Latest artists'))).toHaveLength(20));
    ['Featured artists', 'Most commissioned', 'Random picks'].forEach((name) => {
      expect(namesIn(shelf(name))).toHaveLength(20);
    });
  });

  test('carousel arrows hide at each end and scroll by whole cards', async () => {
    render(<App />);
    // Wait for the real carousel (a placeholder section shows while artists load).
    await waitFor(() => expect(shelf('Featured artists').querySelector('.carousel-track')).toBeInTheDocument());
    const row = shelf('Featured artists');
    const track = row.querySelector('.carousel-track');
    const prev = within(row).getByRole('button', { name: 'Scroll Featured artists left' });
    const next = within(row).getByRole('button', { name: 'Scroll Featured artists right' });
    expect(prev).toBeDisabled(); // nothing to scroll in jsdom yet
    expect(next).toBeDisabled();

    let left = 0;
    Object.defineProperty(track, 'clientWidth', { configurable: true, get: () => 800 });
    Object.defineProperty(track, 'scrollWidth', { configurable: true, get: () => 2600 });
    Object.defineProperty(track, 'scrollLeft', { configurable: true, get: () => left });
    track.querySelectorAll(':scope > li').forEach((li) => {
      li.getBoundingClientRect = () => ({ width: 248, height: 400, top: 0, left: 0, right: 248, bottom: 400, x: 0, y: 0 });
    });
    track.scrollBy = jest.fn();
    fireEvent.scroll(track);
    expect(prev).toBeDisabled();
    expect(next).toBeEnabled();

    fireEvent.click(next);
    // 800px fits three 248px cards (+16px gaps); step = 3 - 1 = 2 cards.
    expect(track.scrollBy).toHaveBeenCalledWith({ left: 2 * 264, behavior: 'smooth' });

    left = 1800; // scrolled to the end
    fireEvent.scroll(track);
    expect(prev).toBeEnabled();
    expect(next).toBeDisabled();
  });

  test('featured artists are re-picked on each load', async () => {
    const featuredNames = () => namesIn(shelf('Featured artists'));
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const { unmount: unmountFirst } = render(<App />);
    await screen.findByText('Featured artists');
    await waitFor(() => expect(featuredNames()).toHaveLength(10));
    const a = featuredNames();
    unmountFirst();

    Math.random.mockReturnValue(0.99);
    render(<App />);
    await waitFor(() => expect(featuredNames()).toHaveLength(10));
    expect(featuredNames()).not.toEqual(a);
    expect(featuredNames()[9]).toBe('Ari'); // the closed shop only fills spare slots, after every open one
  });

  test('shuffled returns every item once', () => {
    const list = [1, 2, 3, 4, 5];
    const out = shuffled(list, () => 0);
    expect(out).toEqual([2, 3, 4, 5, 1]);
    expect([...out].sort()).toEqual(list);
    expect(list).toEqual([1, 2, 3, 4, 5]); // input untouched
  });
});

// ---------------------------------------------------------------------------
// Artist card previews
// ---------------------------------------------------------------------------
const sample = (n, extra = {}) => ({ title: `Piece ${n}`, imageUrl: `https://img.example.com/${n}.png`, ...extra });
const detailWith = (id, samples) => ({
  userId: id, username: 'reef', displayName: 'Reef', bio: '', acceptingCommissions: true,
  defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null,
  showcase: { portfolioSamples: samples }, tiers: [], createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
});

test('previewImages: at most six, featured first, no mature, unsafe or duplicate images', () => {
  const samples = [
    sample(1), sample(2, { isNsfw: true }), sample(3, { isFeatured: true }),
    sample(4, { imageUrl: SCRIPT_URL }), sample(5, { thumbnailUrl: 'https://img.example.com/5-thumb.png' }),
    sample(6), sample(1), sample(7), sample(8), sample(9),
  ];
  const out = previewImages(detailWith('x', samples)).map((i) => i.src);
  expect(out).toEqual([
    'https://img.example.com/3.png', 'https://img.example.com/1.png', 'https://img.example.com/5-thumb.png',
    'https://img.example.com/6.png', 'https://img.example.com/7.png', 'https://img.example.com/8.png',
  ]);
  expect(previewImages(null)).toEqual([]);
});

describe('hover slideshow', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    act(() => jest.runOnlyPendingTimers());
    jest.useRealTimers();
  });
  const advance = (ms) => act(() => jest.advanceTimersByTime(ms));
  const artist = { userId: 'card-1', username: 'reef', displayName: 'Reef', bio: '', acceptingCommissions: true, completedOrdersCount: 2, startingPriceCents: 1500 };

  test('cycles up to six pieces while hovered, loops, and resets on leave', () => {
    const detail = detailWith('card-1', Array.from({ length: 9 }, (_, i) => sample(i + 1)));
    const { container } = render(<ArtistCard artist={artist} detail={detail} />);
    const card = container.querySelector('a.vgen-card');
    const shownSrc = () => container.querySelector('.art-preview img.shown')?.getAttribute('src');
    const loadAll = () => container.querySelectorAll('.art-preview img').forEach((img) => fireEvent.load(img));

    expect(container.querySelectorAll('.art-preview img')).toHaveLength(1); // only the cover before hovering
    expect(screen.getByAltText('Artwork by Reef')).toBeInTheDocument();
    expect(screen.getByText('From $15.00')).toBeInTheDocument();

    fireEvent.mouseEnter(card);
    expect(container.querySelectorAll('.art-preview img')).toHaveLength(6); // capped at six
    loadAll();
    expect(screen.getByText('1 / 6')).toBeInTheDocument();
    advance(1300);
    expect(shownSrc()).toBe('https://img.example.com/2.png');
    expect(screen.getByText('2 / 6')).toBeInTheDocument();
    advance(1300 * 4);
    expect(screen.getByText('6 / 6')).toBeInTheDocument();
    advance(1300);
    expect(shownSrc()).toBe('https://img.example.com/1.png'); // looped back
    advance(1300);

    fireEvent.mouseLeave(card);
    expect(shownSrc()).toBe('https://img.example.com/1.png');
    expect(screen.queryByText(/\/ 6/)).not.toBeInTheDocument();
    advance(5000);
    expect(shownSrc()).toBe('https://img.example.com/1.png'); // timer cleared
  });

  test('skips broken images and falls back when an artist has no artwork', () => {
    const detail = detailWith('card-2', [sample(1), sample(2), sample(3)]);
    const { container, rerender } = render(<ArtistCard artist={artist} detail={detail} />);
    fireEvent.mouseEnter(container.querySelector('a.vgen-card'));
    const imgs = container.querySelectorAll('.art-preview img');
    fireEvent.load(imgs[0]);
    fireEvent.error(imgs[1]);
    fireEvent.load(imgs[2]);
    advance(1300);
    expect(container.querySelector('.art-preview img.shown')).toHaveAttribute('src', 'https://img.example.com/3.png');

    rerender(<ArtistCard artist={artist} detail={detailWith('card-2', [])} />);
    expect(container.querySelector('.art-preview img')).toBeNull();
    expect(container.querySelector('.art-preview .art-fallback')).toBeInTheDocument();
  });
});

describe('artist detail requests', () => {
  test('at most four at once, one request per artist, then served from the session cache', async () => {
    const pending = [];
    let inFlight = 0;
    let peak = 0;
    global.fetch = (url) => new Promise((resolve) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const id = new URL(url).pathname.split('/').pop();
      pending.push(() => {
        inFlight -= 1;
        resolve({ status: 200, ok: true, text: async () => JSON.stringify(detailWith(id, [sample(1)])) });
      });
    });
    const ids = Array.from({ length: 10 }, (_, i) => `limit-${i}`);
    const all = getArtists([...ids, ...ids], 20);
    await waitFor(() => expect(pending.length).toBe(4));
    while (pending.length < 10 || inFlight > 0) {
      const next = pending.find(Boolean);
      pending[pending.indexOf(next)] = null;
      next();
      await act(() => Promise.resolve());
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(Object.keys(await all)).toHaveLength(10);
    expect(peak).toBe(4);
    expect(pending).toHaveLength(10); // no duplicates
    expect(JSON.parse(window.sessionStorage.getItem('crabink:artist:limit-3')).data.userId).toBe('limit-3');
  });

  test('after a 429, new detail requests pause instead of piling up', async () => {
    let count = 0;
    global.fetch = async () => {
      count += 1;
      return { status: 429, ok: false, text: async () => JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }) };
    };
    await expect(getArtist('rate-1')).rejects.toMatchObject({ status: 429 });
    await expect(getArtist('rate-2')).rejects.toThrow(/paused/);
    expect(count).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Commissions: sort and filters
// ---------------------------------------------------------------------------
describe('commissions sort and filters', () => {
  const A = (n, extra) => ({
    userId: `${String(n).padStart(8, 'c')}-cccc-4ccc-8ccc-cccccccccccc`, username: `art${n}`, displayName: `Art ${n}`, bio: '',
    acceptingCommissions: true, defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null,
    startingPriceCents: 2000, ...extra,
  });
  // Art 1: most commissions but closed. Art 2 joined last. Art 3 has a mature piece.
  const artists = [
    A(1, { completedOrdersCount: 9, acceptingCommissions: false }),
    A(2, { completedOrdersCount: 1 }),
    A(3, { completedOrdersCount: 5 }),
  ];
  const joined = { 1: '2026-10-01T00:00:00Z', 2: '2026-11-20T00:00:00Z', 3: '2026-11-01T00:00:00Z' };
  const tier = (id, artistIndex, price, createdAt) => ({
    id: `${id}`.padEnd(8, 'd') + '-dddd-4ddd-8ddd-dddddddddddd', artistId: artists[artistIndex].userId, title: `Tier ${id}`,
    description: 'A tier.', mediumSummary: 'Digital', basePriceCents: price, estimatedTurnaroundDays: 7, updateIntervalDays: 3,
    maxRevisions: 1, isActive: true, createdAt, updatedAt: createdAt,
  });
  const tiers = [tier('t1', 0, 9000, '2026-10-02T00:00:00Z'), tier('t2', 1, 3000, '2026-11-21T00:00:00Z'), tier('t3', 2, 5000, '2026-11-02T00:00:00Z')];
  const page = (items) => ({ items, pagination: { page: 1, limit: 48, totalItems: items.length, totalPages: 1 } });

  beforeEach(() => {
    signedIn();
    routes['GET /api/artists'] = { status: 200, body: page(artists) };
    routes['GET /api/tiers'] = { status: 200, body: page(tiers) };
    artists.forEach((a, i) => {
      routes[`GET /api/artists/${a.userId}`] = {
        status: 200,
        body: {
          ...a, tiers: [], createdAt: joined[i + 1], updatedAt: joined[i + 1],
          showcase: { portfolioSamples: i === 2
            ? [{ title: 'Safe piece', imageUrl: 'https://img.example.com/s.png', medium: 'Digital' }, { title: 'Mature piece', imageUrl: 'https://img.example.com/m.png', medium: 'Digital', isNsfw: true }]
            : [] },
        },
      };
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const artistNames = () => {
    const section = screen.queryByRole('heading', { name: 'Artists' })?.closest('section');
    return section ? [...section.querySelectorAll('.vgen-card-title')].map((e) => e.textContent) : [];
  };
  const tierNames = () => [...screen.getByRole('heading', { name: 'Commission tiers' }).closest('section').querySelectorAll('h3, .vgen-card-title')]
    .map((e) => e.textContent).filter((t) => t.startsWith('Tier '));
  const openPanel = async () => {
    userEvent.click(await screen.findByRole('button', { name: /^Filter/ }));
    return screen.getByRole('dialog', { name: 'Filters' });
  };
  const lastSearch = (path) => new URLSearchParams([...calls].reverse().find((c) => c.pathname === path).search);

  test('sort: trending by default, latest by join/creation date, random on request', async () => {
    window.location.hash = '#/commissions';
    render(<App />);
    await waitFor(() => expect(artistNames()).toEqual(['Art 3', 'Art 2', 'Art 1'])); // open first, then most completed
    expect(screen.getByLabelText('Sort by')).toHaveValue('trending');
    await waitFor(() => expect(tierNames()).toEqual(['Tier t3', 'Tier t2', 'Tier t1']));

    userEvent.selectOptions(screen.getByLabelText('Sort by'), 'latest');
    await waitFor(() => expect(window.location.hash).toBe('#/commissions?sort=latest'));
    await waitFor(() => expect(artistNames()).toEqual(['Art 2', 'Art 3', 'Art 1']));
    expect(tierNames()).toEqual(['Tier t2', 'Tier t3', 'Tier t1']);

    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    userEvent.selectOptions(screen.getByLabelText('Sort by'), 'random');
    await waitFor(() => expect(window.location.hash).toBe('#/commissions?sort=random'));
    expect([...artistNames()].sort()).toEqual(['Art 1', 'Art 2', 'Art 3']);
    expect(screen.getByRole('button', { name: 'Shuffle' })).toBeInTheDocument();
    const searches = calls.filter((c) => c.pathname === '/api/artists').length;
    userEvent.click(screen.getByRole('button', { name: 'Shuffle' }));
    expect(calls.filter((c) => c.pathname === '/api/artists').length).toBe(searches); // reorders without refetching
  });

  test('price range: validated in the panel, sent to the API in cents, shown as a chip, reset cleanly', async () => {
    window.location.hash = '#/commissions';
    render(<App />);
    await waitFor(() => expect(artistNames()).toHaveLength(3));
    let panel = await openPanel();
    userEvent.type(within(panel).getByLabelText('Min price'), '50');
    userEvent.type(within(panel).getByLabelText('Max price'), '20');
    expect(within(panel).getByRole('alert')).toHaveTextContent('Min price can’t be more than max price.');
    expect(within(panel).getByRole('button', { name: 'Show results' })).toBeDisabled();
    userEvent.clear(within(panel).getByLabelText('Max price'));
    userEvent.type(within(panel).getByLabelText('Max price'), '80.50');
    userEvent.click(within(panel).getByRole('button', { name: 'Show results' }));

    await waitFor(() => expect(window.location.hash).toBe('#/commissions?min=50&max=80.50'));
    await waitFor(() => expect(lastSearch('/api/tiers').get('minPriceCents')).toBe('5000'));
    expect(lastSearch('/api/tiers').get('maxPriceCents')).toBe('8050');
    expect(lastSearch('/api/artists').get('minPriceCents')).toBe('5000');
    expect(screen.getByRole('button', { name: /^Filter/ })).toHaveTextContent('1');
    expect(screen.getByRole('button', { name: 'Remove $50 – $80.5' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // No matches: a clear message.
    routes['GET /api/artists'] = { status: 200, body: page([]) };
    routes['GET /api/tiers'] = { status: 200, body: page([]) };
    panel = await openPanel();
    userEvent.clear(within(panel).getByLabelText('Min price'));
    userEvent.type(within(panel).getByLabelText('Min price'), '900');
    userEvent.clear(within(panel).getByLabelText('Max price'));
    userEvent.click(within(panel).getByRole('button', { name: 'Show results' }));
    expect(await screen.findByText('No artists or tiers priced $900 and up match. Try widening the price range.')).toBeInTheDocument();

    userEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(window.location.hash).toBe('#/commissions'));
    expect(screen.getByRole('button', { name: /^Filter/ })).not.toHaveTextContent(/\d/);
  });

  test('category stays in sync between the panel and the tiles, and tiles keep other filters', async () => {
    window.location.hash = '#/commissions?sort=latest&open=1';
    render(<App />);
    await screen.findByRole('heading', { name: 'All commissions' });
    expect(lastSearch('/api/artists').get('acceptingCommissions')).toBe('true');
    const panel = await openPanel();
    expect(within(panel).getByRole('switch', { name: /Open now/ })).toBeChecked();
    userEvent.selectOptions(within(panel).getByLabelText('Category / style'), 'pixel-art');
    userEvent.click(within(panel).getByRole('button', { name: 'Show results' }));
    await waitFor(() => expect(window.location.hash).toBe('#/commissions?category=pixel-art&sort=latest&open=1'));
    const tile = screen.getByRole('link', { name: 'Pixel Art' });
    expect(tile).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: /^Filter/ })).toHaveTextContent('2');
    // Clicking the active tile clears the category but keeps sort and Open now.
    expect(tile).toHaveAttribute('href', '#/commissions?sort=latest&open=1');
    expect(screen.getByRole('link', { name: 'Stickers' })).toHaveAttribute('href', '#/commissions?category=stickers&sort=latest&open=1');
  });

  test('sensitive content is hidden by default and listed (still covered) when switched on', async () => {
    window.location.hash = '#/commissions';
    render(<App />);
    expect(await screen.findByText(/1 sensitive piece is hidden/)).toBeInTheDocument();
    expect(screen.getByText('Safe piece')).toBeInTheDocument();
    expect(screen.queryByText('Mature piece')).not.toBeInTheDocument();
    const panel = await openPanel();
    userEvent.click(within(panel).getByRole('switch', { name: /Show sensitive content/ }));
    userEvent.click(within(panel).getByRole('button', { name: 'Show results' }));
    await waitFor(() => expect(window.location.hash).toBe('#/commissions?sensitive=1'));
    expect(await screen.findByText('Mature piece')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mature piece. Show it' })).toBeInTheDocument(); // still covered
    expect(screen.queryByText(/sensitive piece is hidden/)).not.toBeInTheDocument();
  });

  test('checkPrice handles blanks, cents, and bad input', () => {
    expect(checkPrice('', '')).toEqual({ minCents: undefined, maxCents: undefined });
    expect(checkPrice('0', '25.5')).toEqual({ minCents: undefined, maxCents: 2550 });
    expect(checkPrice('10', '')).toEqual({ minCents: 1000, maxCents: undefined });
    expect(checkPrice('abc', '')).toHaveProperty('error');
    expect(checkPrice('', '0.5')).toHaveProperty('error', 'Max price must be at least $1.');
    expect(checkPrice('30', '20')).toHaveProperty('error', 'Min price can’t be more than max price.');
  });
});

// ---------------------------------------------------------------------------
// Local image files: avatar uploads and device-only portfolio drafts
// ---------------------------------------------------------------------------
describe('local image files', () => {
  const PNG = (name = 'crab.png', bytes = 2048, type = 'image/png') => new File([new Uint8Array(bytes)], name, { type });
  const DATA = 'data:image/jpeg;base64,QUJDRA==';
  afterEach(() => jest.restoreAllMocks());

  test('image file checks: allowed types, size limits, readable titles', () => {
    expect(() => checkImageFile(PNG(), 5 * 1024 * 1024)).not.toThrow();
    expect(() => checkImageFile(PNG('anim.gif', 10, 'image/gif'), 1024)).not.toThrow();
    expect(() => checkImageFile(PNG('x.svg', 10, 'image/svg+xml'), 1024)).toThrow('PNG, JPEG, WebP or GIF');
    expect(() => checkImageFile(PNG('notes.txt', 10, 'text/plain'), 1024)).toThrow('PNG, JPEG, WebP or GIF');
    expect(() => checkImageFile(PNG('big.png', 6 * 1024 * 1024), 5 * 1024 * 1024)).toThrow('That image is 6 MB. Please choose one under 5 MB.');
    expect(titleFromFileName('my-cozy_crab.final.png')).toBe('my cozy crab final');
    expect(isDataImage(DATA)).toBe(true);
    expect(isDataImage('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(isDataImage('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);
    expect(isDataImage('https://img.example.com/a.png')).toBe(false);
  });

  test('device drafts: only valid images are kept, within the storage budget', () => {
    const big = `data:image/jpeg;base64,${'A'.repeat(2 * 1024 * 1024)}`;
    const result = saveDeviceDrafts(USER.id, [
      { title: 'One', medium: 'Ink', localImage: DATA },
      { title: 'Two', medium: 'Ink', localImage: big },
      { title: 'Three', medium: 'Ink', localImage: big }, // over the ~3.5 MB budget
    ]);
    expect(result).toEqual({ saved: 2, dropped: 1 });
    expect(loadDeviceDrafts(USER.id).map((d) => d.title)).toEqual(['One', 'Two']);
    window.localStorage.setItem(`crabink:portfolio-drafts:${USER.id}`, JSON.stringify([{ title: 'Bad', localImage: SCRIPT_URL }]));
    expect(loadDeviceDrafts(USER.id)).toEqual([]);
  });

  test('uploaded images are published as data URLs; older device-only drafts become pieces; bad sources refused', () => {
    const draft = draftFromShowcase(
      { portfolioSamples: [{ title: 'Live', imageUrl: 'https://img.example.com/live.png', medium: 'Ink' }] },
      [{ title: 'Draft', medium: 'Ink', isNsfw: false, localImage: DATA }],
    );
    const sent = showcaseFromDraft(draft);
    expect(sent.portfolioSamples.map((x) => [x.title, x.imageUrl])).toEqual([
      ['Live', 'https://img.example.com/live.png'],
      ['Draft', DATA],
    ]);
    expect(JSON.stringify(sent)).not.toContain('localImage');

    expect(safeImageSrc(DATA)).toBe(DATA);
    expect(safeImageSrc('https://img.example.com/a.png')).toBe('https://img.example.com/a.png');
    expect(safeImageSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(safeImageSrc('data:text/html,<script>1</script>')).toBeNull();
    expect(safeImageSrc(SCRIPT_URL)).toBeNull();
    expect(safeImageSrc(`data:image/jpeg;base64,${'A'.repeat(300000)}`)).toBeNull(); // over the API's cap

    // The whole request must fit the API's 4 MB limit for artist profile writes.
    const big = `data:image/jpeg;base64,${'A'.repeat(299000)}`;
    expect(bodyTooLarge({ showcase: { portfolioSamples: Array.from({ length: 10 }, () => ({ imageUrl: big })) } })).toBe(0);
    expect(bodyTooLarge({ showcase: { portfolioSamples: Array.from({ length: 15 }, () => ({ imageUrl: big })) } })).toBeGreaterThan(4);
  });

  test('settings: an uploaded picture is a preview until Save changes, and never reaches the API', async () => {
    signedIn();
    window.location.hash = '#/settings';
    jest.spyOn(imagesModule, 'fileToAvatarImage').mockResolvedValue(DATA);
    render(<App />);
    const input = await screen.findByLabelText('Upload a picture');
    expect(input).toHaveAttribute('accept', 'image/png,image/jpeg,image/webp,image/gif');
    userEvent.upload(input, PNG());
    expect(await screen.findByText(/Preview only: press Save changes/)).toBeInTheDocument();
    const menuButton = screen.getByRole('button', { name: /account menu/i });
    expect(menuButton.querySelector('img')).toBeNull(); // the header still shows the saved (default) crab
    expect(loadPrefs(USER.id).avatar).toBeNull();
    userEvent.click(screen.getAllByRole('button', { name: 'Save changes' })[0]);
    expect(await screen.findByText('Profile picture updated')).toBeInTheDocument();
    // The header avatar shows the new picture straight away.
    expect(screen.getByRole('button', { name: /account menu/i }).querySelector('img')).toHaveAttribute('src', DATA);
    expect(loadPrefs(USER.id).avatar).toEqual({ kind: 'upload', value: DATA });
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });

  test('settings: a wrong file type shows an error toast and changes nothing', async () => {
    signedIn();
    window.location.hash = '#/settings';
    render(<App />);
    userEvent.upload(await screen.findByLabelText('Upload a picture'), PNG('notes.txt', 10, 'text/plain'));
    expect(await screen.findByText('That picture didn’t work')).toBeInTheDocument();
    expect(screen.getByText('Please choose a PNG, JPEG, WebP or GIF image.')).toBeInTheDocument();
    expect(loadPrefs(USER.id).avatar).toBeNull();
  });

  test('portfolio: a chosen file is published and shown; ? tooltips explain each field', async () => {
    signedIn();
    jest.spyOn(imagesModule, 'fileToPortfolioImage').mockResolvedValue(DATA);
    let samples = [{ _id: 'p1', title: 'Live piece', imageUrl: 'https://img.example.com/live.png', medium: 'Ink' }];
    const profile = () => ({
      userId: USER.id, username: USER.username, displayName: USER.displayName, bio: 'Hi', acceptingCommissions: true,
      defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, tiers: [],
      createdAt: USER.createdAt, updatedAt: USER.createdAt,
      showcase: { mediums: [], tags: [], socialLinks: [], portfolioSamples: samples },
    });
    routes[`GET /api/artists/${USER.id}`] = () => ({ status: 200, body: profile() });
    routes[`PATCH /api/artists/${USER.id}`] = () => {
      samples = calls.at(-1).body.showcase.portfolioSamples;
      return { status: 200, body: profile() };
    };
    window.location.hash = '#/profile';
    render(<App />);
    userEvent.click(await screen.findByRole('button', { name: 'Edit portfolio' }));

    // A "?" beside each part of the form, with the explanation linked for screen readers.
    expect(screen.getByRole('button', { name: 'About mediums' })).toHaveAccessibleDescription(PORTFOLIO_HELP.mediums);
    expect(screen.getByRole('button', { name: 'About other tags' })).toHaveAccessibleDescription(PORTFOLIO_HELP.tags);
    expect(screen.getByRole('button', { name: 'About portfolio pieces' })).toHaveAccessibleDescription(PORTFOLIO_HELP.pieces);
    expect(screen.getByRole('button', { name: 'About links to your work' })).toHaveAccessibleDescription(PORTFOLIO_HELP.links);
    expect(PORTFOLIO_HELP.links).toBe('If you have your own webpage, Carrd, or social gallery to display more of your work, feel free to share it here.');
    userEvent.hover(screen.getByRole('button', { name: 'About mediums' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent(PORTFOLIO_HELP.mediums);

    userEvent.upload(screen.getByLabelText('Add from device'), PNG('sleepy-crab.png'));
    const title = await screen.findByDisplayValue('sleepy crab');
    const row = title.closest('.sample-row');
    expect(within(row).getByText('Uploaded from your device')).toBeInTheDocument();
    expect(within(row).queryByLabelText('Image address')).not.toBeInTheDocument();
    // Switching to a web address and back works.
    userEvent.click(within(row).getByRole('button', { name: 'Use a web address instead' }));
    expect(within(row).getByLabelText('Image address')).toHaveValue('');
    userEvent.upload(within(row).getByLabelText('Choose file'), PNG('sleepy-crab.png'));
    await within(row).findByText('Uploaded from your device');
    userEvent.type(within(row).getByLabelText('Medium'), 'Digital');

    userEvent.click(screen.getByRole('button', { name: 'Save portfolio' }));
    expect(await screen.findByText('Portfolio saved')).toBeInTheDocument();
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch.body.showcase.portfolioSamples.map((x) => [x.title, x.imageUrl])).toEqual([
      ['Live piece', 'https://img.example.com/live.png'],
      ['sleepy crab', DATA],
    ]);
    // Shown on the profile like any other piece.
    const figure = (await screen.findByText('sleepy crab')).closest('figure');
    expect(figure.querySelector('img')).toHaveAttribute('src', DATA);
  });
});

test('the avatar menu marks only the page you are on', async () => {
  signedIn();
  window.location.hash = '#/';
  render(<App />);
  const currentItems = () => screen.getAllByRole('menuitem')
    .filter((el) => el.getAttribute('aria-current') === 'page')
    .map((el) => el.textContent);

  await openMenu();
  expect(currentItems()).toEqual([]); // Home is not in the menu, so nothing is current
  expect(screen.getByRole('menuitem', { name: 'Profile' })).not.toHaveClass('is-current');
  expect(document.activeElement).toHaveTextContent('Profile'); // focus starts at the top, unstyled

  for (const [hash, label] of [['#/settings', 'Settings'], ['#/orders', 'My Orders'], ['#/profile', 'Profile']]) {
    userEvent.keyboard('{esc}');
    act(() => { window.location.hash = hash; });
    await waitFor(() => expect(window.location.hash).toBe(hash));
    await openMenu();
    await waitFor(() => expect(currentItems()).toEqual([label]));
    expect(screen.getByRole('menuitem', { name: label })).toHaveClass('is-current');
    expect(document.activeElement).toHaveTextContent(label); // the menu opens on the current page
  }
});

// ---------------------------------------------------------------------------
// Settings always finishes loading
// ---------------------------------------------------------------------------
describe('settings loading', () => {
  const PROFILE = {
    userId: USER.id, username: USER.username, displayName: USER.displayName, bio: 'I paint crabs.', acceptingCommissions: true,
    defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, tiers: [],
    createdAt: USER.createdAt, updatedAt: USER.createdAt, showcase: { mediums: [], tags: [], portfolioSamples: [], socialLinks: [] },
  };

  test('apiFetch gives up on a request that never answers (TIMEOUT) and clears its timer otherwise', async () => {
    jest.useFakeTimers();
    try {
      global.fetch = (url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
      const pending = apiFetch('/api/auth/me');
      jest.advanceTimersByTime(REQUEST_TIMEOUT_MS);
      await expect(pending).rejects.toMatchObject({ status: 0, code: 'TIMEOUT' });

      global.fetch = async () => ({ status: 200, ok: true, text: async () => '{"ok":true}' });
      await expect(apiFetch('/api/tiers')).resolves.toEqual({ ok: true });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a failed artist profile still opens Settings: picture and name work, artist details retry in place', async () => {
    signedIn();
    let profileUp = false;
    routes[`GET /api/artists/${USER.id}`] = () => (profileUp ? { status: 200, body: PROFILE } : fail(500, 'INTERNAL_ERROR'));
    window.location.hash = '#/settings';
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    expect(screen.getByText('Your artist details couldn’t load.')).toBeInTheDocument();
    expect(screen.getByLabelText('Display name')).toBeEnabled();
    expect(screen.getByLabelText('Bio')).toBeDisabled(); // it may live on the profile
    expect(screen.queryByRole('link', { name: 'Artist details' })).not.toBeInTheDocument();
    expect(screen.queryByText(/open a shop/i)).not.toBeInTheDocument(); // not mistaken for "no profile"

    profileUp = true;
    userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: 'Artist details' })).toBeInTheDocument();
    expect(screen.queryByText('Your artist details couldn’t load.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Bio')).toHaveValue('I paint crabs.');
    expect(screen.getByLabelText('Bio')).toBeEnabled();
  });

});

// ---------------------------------------------------------------------------
// Roles: applying as CLIENT, seller-only choice and switching
// ---------------------------------------------------------------------------
describe('roles and seller-only mode', () => {
  const HELP = 'This account stays for selling only if you like buying with privacy on another account labeled as client. This option can be disabled on settings.';
  const artistDetail = {
    userId: USER.id, username: USER.username, displayName: USER.displayName, bio: 'I paint crabs.', acceptingCommissions: true,
    defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, tiers: [],
    createdAt: USER.createdAt, updatedAt: USER.createdAt, showcase: { mediums: [], tags: [], portfolioSamples: [], socialLinks: [] },
  };

  const fillTierFields = () => {
    userEvent.type(screen.getByLabelText('What are you offering?'), 'Crab portrait');
    userEvent.type(screen.getByLabelText('Medium and format'), 'PNG');
    userEvent.type(screen.getByLabelText(/what's included/i), 'One crab');
    userEvent.type(screen.getByLabelText('Price in dollars'), '19.99');
  };

  test('a CLIENT can apply; "Become only an artist?" has the ? tooltip and makes the account ARTIST', async () => {
    let role = 'CLIENT';
    routes['GET /api/auth/me'] = () => ({ status: 200, body: { user: { ...USER, role } } });
    routes['POST /api/artists'] = () => {
      role = calls.at(-1).body.sellerOnly ? 'ARTIST' : 'BOTH';
      return { status: 201, body: artistDetail };
    };
    routes['POST /api/tiers'] = { status: 201, body: {} };
    // No profile until the account applies.
    routes[`GET /api/artists/${USER.id}`] = () => (role === 'CLIENT' ? fail(404, 'NOT_FOUND') : { status: 200, body: artistDetail });
    window.location.hash = '#/apply';
    render(<App />);
    userEvent.type(await screen.findByLabelText('About you and your art'), 'I paint crabs.');
    expect(screen.queryByText(/created for buying only/i)).not.toBeInTheDocument();
    userEvent.click(screen.getByRole('button', { name: 'Add a link' }));
    userEvent.type(screen.getByLabelText('Site 1'), 'Portfolio');
    userEvent.type(screen.getByLabelText('Address'), 'https://example.com');
    userEvent.click(screen.getByRole('button', { name: /next/i }));

    const box = await screen.findByLabelText('Become only an artist?');
    expect(box).not.toBeChecked();
    const tip = screen.getByRole('button', { name: 'About becoming only an artist' });
    expect(tip).toHaveAccessibleDescription(HELP); // linked even while hidden
    expect(screen.getByRole('tooltip', { hidden: true })).not.toBeVisible();
    userEvent.hover(tip);
    expect(screen.getByRole('tooltip')).toHaveTextContent(HELP);
    userEvent.unhover(tip);
    expect(screen.getByRole('tooltip', { hidden: true })).not.toBeVisible();

    userEvent.click(box);
    fillTierFields();
    userEvent.click(screen.getByRole('button', { name: 'Open my shop' }));
    expect(await screen.findByRole('heading', { name: 'Your shop is open' })).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST' && c.pathname === '/api/artists').body.sellerOnly).toBe(true);
    expect(screen.getByText(/seller-only\. You can change that in Settings/)).toBeInTheDocument();
    // The account was re-read, so the header menu shows the new role.
    await waitFor(() => expect(calls.filter((c) => c.pathname === '/api/auth/me').length).toBeGreaterThan(1));
    await openMenu();
    expect(await screen.findByText('Artist (seller only)')).toBeInTheDocument();
  });

  test('settings: an artist switches between selling only and selling + buying', async () => {
    let role = 'BOTH';
    routes['GET /api/auth/me'] = () => ({ status: 200, body: { user: { ...USER, role } } });
    routes[`GET /api/artists/${USER.id}`] = { status: 200, body: artistDetail };
    routes[`PATCH /api/artists/${USER.id}`] = () => {
      const { sellerOnly } = calls.at(-1).body;
      if (sellerOnly !== undefined) role = sellerOnly ? 'ARTIST' : 'BOTH';
      return { status: 200, body: artistDetail };
    };
    window.location.hash = '#/settings?section=artist';
    render(<App />);
    const toggle = await screen.findByLabelText('Seller-only account (Artist only)');
    expect(toggle).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'About seller-only accounts' })).toHaveAccessibleDescription(HELP);

    userEvent.click(toggle);
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(calls.filter((c) => c.method === 'PATCH').at(-1).body.sellerOnly).toBe(true);
    expect(await screen.findByText('Artist (seller only)')).toBeInTheDocument(); // Account row

    // Saving again without touching the switch leaves the role alone.
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2));
    expect(calls.filter((c) => c.method === 'PATCH').at(-1).body).not.toHaveProperty('sellerOnly');

    userEvent.click(screen.getByLabelText('Seller-only account (Artist only)'));
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PATCH').at(-1).body.sellerOnly).toBe(false));
    expect(await screen.findByText('Artist & commissioner')).toBeInTheDocument();
  });

  test('a seller-only account is told why it cannot order, and where to change it', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'ARTIST' } } };
    const other = '99999999-9999-4999-8999-999999999999';
    routes[`GET /api/artists/${other}`] = {
      status: 200,
      body: { ...artistDetail, userId: other, username: 'reef', displayName: 'Reef', tiers: [{ id: '88888888-8888-4888-8888-888888888888', artistId: other, title: 'Bust', description: 'A bust.', mediumSummary: 'Digital', basePriceCents: 2500, estimatedTurnaroundDays: 7, updateIntervalDays: 3, maxRevisions: 1, isActive: true }] },
    };
    window.location.hash = `#/artist/${other}`;
    render(<App />);
    expect(await screen.findByText(/seller-only, so it can’t place orders\. You can turn seller-only off in Settings/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Commission this' })).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// Light / dark theme toggle in the header
// ---------------------------------------------------------------------------
describe('theme toggle', () => {
  beforeEach(() => document.documentElement.removeAttribute('data-theme'));
  const toggle = () => screen.getByRole('switch', { name: 'Dark mode' });

  test('switches light ⇄ dark, shows moon then sun, and remembers the choice', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: 'By artists, for artists' });
    const button = toggle();
    expect(button).not.toBeChecked();
    expect(button).toHaveAttribute('title', 'Switch to dark mode');
    expect(button).not.toHaveClass('is-dark'); // moon showing
    expect(document.documentElement).toHaveAttribute('data-theme', 'light');

    userEvent.click(button);
    expect(button).toBeChecked();
    expect(button).toHaveClass('is-dark'); // sun showing
    expect(button).toHaveAttribute('title', 'Switch to light mode');
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    expect(window.localStorage.getItem('crabink:theme')).toBe('dark');

    userEvent.click(button);
    expect(document.documentElement).toHaveAttribute('data-theme', 'light');
    expect(window.localStorage.getItem('crabink:theme')).toBe('light');
  });

  test('a saved dark theme is used on load; blocked storage falls back to light', async () => {
    window.localStorage.setItem('crabink:theme', 'dark');
    const { unmount: unmountFirst } = render(<App />);
    await screen.findByRole('heading', { name: 'By artists, for artists' });
    expect(toggle()).toBeChecked();
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    unmountFirst();

    document.documentElement.removeAttribute('data-theme');
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<App />);
    expect(await screen.findByRole('switch', { name: 'Dark mode' })).not.toBeChecked();
    userEvent.click(toggle()); // still works for this visit
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    jest.restoreAllMocks();
  });

  test('the toggle sits just before the avatar, on the right of the header', async () => {
    signedIn();
    render(<App />);
    const pfp = await screen.findByRole('button', { name: /account menu/i });
    const slot = pfp.closest('.account-slot');
    const controls = [...slot.querySelectorAll('button')].filter((b) => !b.closest('.profile-dropdown'));
    expect(controls.map((b) => b.getAttribute('aria-label'))).toEqual(['Notifications', 'Dark mode', `Account menu for ${USER.displayName}`]);
    expect(document.querySelector('.topbar-left .nav-links')).toBeInTheDocument();
    expect(document.querySelector('.topbar-inner > .header-search')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Fixed-size text boxes with character limits
// ---------------------------------------------------------------------------
describe('text limits', () => {
  const artist = (extra = {}) => ({
    userId: USER.id, username: USER.username, displayName: USER.displayName, bio: 'Short bio.', acceptingCommissions: true,
    defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, tiers: [],
    createdAt: USER.createdAt, updatedAt: USER.createdAt, showcase: { mediums: [], tags: [], portfolioSamples: [], socialLinks: [] },
    ...extra,
  });
  const patches = (path) => calls.filter((c) => c.method === 'PATCH' && c.pathname === path);

  test('clampText stops growth past the limit but always allows shortening', () => {
    expect(clampText('', 'abc', 5)).toBe('abc');
    expect(clampText('abc', 'abcdefgh', 5)).toBe('abcde');
    expect(clampText('x'.repeat(8), 'x'.repeat(9), 5)).toBe('x'.repeat(8)); // older long text can't grow…
    expect(clampText('x'.repeat(8), 'x'.repeat(7), 5)).toBe('x'.repeat(7)); // …but can shrink
    expect(LIMITS).toEqual({ userBio: 300, artistBio: 1000, tierDescription: 1000, orderBrief: 300, revisionNote: 300, artistUpdateNote: 300 });
  });

  test('settings bio: fixed 4-row box, 300 limit, live counter, clamped paste', async () => {
    signedIn();
    window.location.hash = '#/settings';
    render(<App />);
    const bio = await screen.findByLabelText('Bio');
    expect(bio).toHaveAttribute('maxLength', '300');
    expect(bio).toHaveAttribute('rows', '4');
    expect(bio).toHaveClass('fixed', 'rows-4');
    expect(bio).toHaveAccessibleDescription(/0 \/ 300 characters/);
    userEvent.type(bio, 'Hello crabs');
    expect(screen.getByText(/^11 \/ 300/)).toBeInTheDocument();
    fireEvent.change(bio, { target: { value: 'y'.repeat(450) } }); // a long paste
    expect(bio.value).toHaveLength(300);
    expect(screen.getByText(/^300 \/ 300/)).toHaveClass('near');
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(loadPrefs(USER.id).bio).toHaveLength(300);
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });

  test('settings bio: a longer saved artist bio is kept unless edited, and edits must fit 300', async () => {
    signedIn();
    const long = 'z'.repeat(812);
    routes[`GET /api/artists/${USER.id}`] = { status: 200, body: artist({ bio: long }) };
    routes[`PATCH /api/artists/${USER.id}`] = { status: 200, body: artist({ bio: long }) };
    window.location.hash = '#/settings';
    render(<App />);
    const bio = await screen.findByLabelText('Bio');
    expect(bio.value).toHaveLength(812); // never cut on load
    expect(screen.getByText(/^812 \/ 300/)).toHaveClass('over');
    expect(screen.getByText(/longer than the 300 allowed here/)).toBeInTheDocument();

    // Saving the account without touching the bio sends nothing for it.
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(patches(`/api/artists/${USER.id}`)).toHaveLength(0);

    // Editing it (still too long) is refused with a toast, and nothing is sent.
    fireEvent.change(bio, { target: { value: long.slice(1) } });
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Bio too long')).toBeInTheDocument();
    expect(patches(`/api/artists/${USER.id}`)).toHaveLength(0);

    // Artist details save their own fields only, never the bio (the unsaved bio edit is discarded on the way).
    userEvent.click(screen.getByRole('link', { name: 'Artist details' }));
    userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Yes, discard' }));
    userEvent.click(await screen.findByLabelText('Open for commissions'));
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches(`/api/artists/${USER.id}`)).toHaveLength(1));
    expect(patches(`/api/artists/${USER.id}`)[0].body).not.toHaveProperty('bio');
  });

  test('onboarding "About you and your art" and tier "What\'s included": 1000 limits with counters', async () => {
    signedIn();
    window.location.hash = '#/apply';
    render(<App />);
    const about = await screen.findByLabelText('About you and your art');
    expect(about).toHaveAttribute('maxLength', '1000');
    expect(about).toHaveClass('fixed');
    fireEvent.change(about, { target: { value: 'a'.repeat(1500) } });
    expect(about.value).toHaveLength(1000);
    expect(screen.getByText(/^1,000 \/ 1,000/)).toBeInTheDocument();

    userEvent.click(screen.getByRole('button', { name: 'Add a link' }));
    userEvent.type(screen.getByLabelText('Site 1'), 'Portfolio');
    userEvent.type(screen.getByLabelText('Address'), 'https://example.com');
    userEvent.click(screen.getByRole('button', { name: /next/i }));
    const included = await screen.findByLabelText(/what's included/i);
    expect(included).toHaveAttribute('maxLength', '1000');
    expect(included).toHaveClass('fixed', 'rows-6');
    expect(included).toHaveAccessibleDescription(/0 \/ 1,000 characters/);
    fireEvent.change(included, { target: { value: 'b'.repeat(1200) } });
    expect(included.value).toHaveLength(1000);
  });

  test('an older tier over 1000 characters must be shortened before it can be saved', async () => {
    signedIn();
    const tier = {
      id: '77777777-7777-4777-8777-777777777777', artistId: USER.id, title: 'Old tier', description: 'd'.repeat(1200),
      mediumSummary: 'Digital', basePriceCents: 2500, estimatedTurnaroundDays: 7, updateIntervalDays: 3, maxRevisions: 1,
      isActive: true, createdAt: USER.createdAt, updatedAt: USER.createdAt,
    };
    routes[`GET /api/artists/${USER.id}`] = { status: 200, body: artist() };
    routes[`GET /api/artists/${USER.id}/tiers`] = { status: 200, body: { artistId: USER.id, items: [tier] } };
    routes[`PATCH /api/tiers/${tier.id}`] = { status: 200, body: tier };
    window.location.hash = '#/profile';
    render(<App />);
    userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const included = screen.getByLabelText(/what's included/i);
    expect(included.value).toHaveLength(1200);
    expect(screen.getByText(/^1,200 \/ 1,000/)).toHaveClass('over');
    userEvent.click(screen.getByRole('button', { name: 'Save tier' }));
    expect(await screen.findByText(/Shorten it to 1,000 to save/)).toBeInTheDocument();
    expect(patches(`/api/tiers/${tier.id}`)).toHaveLength(0);

    fireEvent.change(included, { target: { value: 'd'.repeat(900) } });
    userEvent.click(screen.getByRole('button', { name: 'Save tier' }));
    await waitFor(() => expect(patches(`/api/tiers/${tier.id}`)).toHaveLength(1));
    expect(patches(`/api/tiers/${tier.id}`)[0].body.description).toHaveLength(900);
  });

  test('edit portfolio has "About you and your art" (1000); the bio is sent only when changed', async () => {
    signedIn();
    routes[`GET /api/artists/${USER.id}`] = { status: 200, body: artist({ bio: 'Painter of crabs.' }) };
    routes[`PATCH /api/artists/${USER.id}`] = { status: 200, body: artist() };
    window.location.hash = '#/profile';
    render(<App />);
    userEvent.click(await screen.findByRole('button', { name: 'Edit portfolio' }));
    const about = screen.getByLabelText('About you and your art');
    expect(about).toHaveValue('Painter of crabs.');
    expect(about).toHaveAttribute('maxLength', '1000');
    userEvent.click(screen.getByRole('button', { name: 'Save portfolio' }));
    await waitFor(() => expect(patches(`/api/artists/${USER.id}`)).toHaveLength(1));
    expect(patches(`/api/artists/${USER.id}`)[0].body).not.toHaveProperty('bio');

    userEvent.click(await screen.findByRole('button', { name: 'Edit portfolio' }));
    fireEvent.change(screen.getByLabelText('About you and your art'), { target: { value: 'New, longer artist bio.' } });
    userEvent.click(screen.getByRole('button', { name: 'Save portfolio' }));
    await waitFor(() => expect(patches(`/api/artists/${USER.id}`)).toHaveLength(2));
    expect(patches(`/api/artists/${USER.id}`)[1].body.bio).toBe('New, longer artist bio.');
  });
});

// ---------------------------------------------------------------------------
// "Limit of characters reached": shake + message on every capped field
// ---------------------------------------------------------------------------
describe('character limit feedback', () => {
  const MSG = 'Limit of characters reached';

  test('only real insertions count: printable keys and Enter in textareas, not editing keys or shortcuts', () => {
    const area = document.createElement('textarea');
    area.maxLength = 5;
    area.value = 'abcde';
    document.body.appendChild(area);
    const key = (k, extra = {}) => charsFromKey({ key: k, ...extra }, area);
    expect(key('x')).toBe(1);
    expect(key('Enter')).toBe(1);
    for (const k of ['Backspace', 'Delete', 'ArrowLeft', 'Home', 'Tab', 'Shift']) expect(key(k)).toBe(0);
    expect(key('a', { ctrlKey: true })).toBe(0);
    expect(key('v', { metaKey: true })).toBe(0);
    expect(key('x', { isComposing: true })).toBe(0);
    area.setSelectionRange(5, 5);
    expect(wouldOverflow(area, 1)).toBe(true);
    area.setSelectionRange(0, 2); // typing over a selection replaces it
    expect(wouldOverflow(area, 1)).toBe(false);
    const input = document.createElement('input');
    input.maxLength = 3;
    expect(charsFromKey({ key: 'Enter' }, input)).toBe(0); // Enter does not add text to an input
    area.remove();
  });

  test('revision note: 300 characters, fixed size, counter; shake + message at the limit, cleared below it', async () => {
    signedIn();
    serveOrder(() => order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }));
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const note = await screen.findByLabelText('What would you like changed?');
    expect(note).toHaveAttribute('maxLength', '300');
    expect(note).toHaveClass('fixed', 'rows-4');
    expect(note).toHaveAccessibleDescription(/0 \/ 300 characters/);

    fireEvent.input(note, { target: { value: 'n'.repeat(300) } });
    expect(screen.getByText(/^300 \/ 300/)).toBeInTheDocument();
    expect(screen.queryByText(MSG)).not.toBeInTheDocument();

    fireEvent.keyDown(note, { key: 'Backspace' }); // editing keys never warn
    expect(note).not.toHaveAttribute('data-limit-shake');
    fireEvent.keyDown(note, { key: 'q' }); // one more character
    expect(note).toHaveAttribute('data-limit-shake');
    expect(screen.getByText(MSG)).toBeInTheDocument();

    fireEvent.input(note, { target: { value: 'n'.repeat(299) } }); // back under the limit
    expect(screen.queryByText(MSG)).not.toBeInTheDocument();

    fireEvent.paste(note, { clipboardData: { getData: () => 'too long to fit' } }); // a paste that gets cut
    expect(screen.getByText(MSG)).toBeInTheDocument();
  });

  test('artist update notes: 300 characters, fixed size, counter; shake + message at the limit', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    serveOrder(() => order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true, clientId: '77777777-7777-4777-8777-777777777777', artistId: USER.id }));
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const notes = await screen.findByLabelText('Notes for the commissioner');
    expect(notes).toHaveAttribute('maxLength', '300');
    expect(notes).toHaveClass('textarea', 'fixed', 'rows-4'); // no resize handle
    expect(notes).toHaveAccessibleDescription(/0 \/ 300 characters/);

    fireEvent.input(notes, { target: { value: 'w'.repeat(300) } });
    expect(screen.getByText(/^300 \/ 300/)).toBeInTheDocument();
    expect(screen.queryByText(MSG)).not.toBeInTheDocument();
    fireEvent.keyDown(notes, { key: 'q' }); // one more character
    expect(notes).toHaveAttribute('data-limit-shake');
    expect(screen.getByText(MSG)).toBeInTheDocument();

    fireEvent.input(notes, { target: { value: 'w'.repeat(299) } }); // back under the limit
    expect(screen.queryByText(MSG)).not.toBeInTheDocument();
    fireEvent.input(notes, { target: { value: 'w'.repeat(400) } }); // a long paste is cut to 300
    expect(notes.value).toHaveLength(300);
  });

  test('commission brief: 300 characters with counter and fixed height', async () => {
    signedIn();
    const other = '99999999-9999-4999-8999-999999999999';
    const TIER = '88888888-8888-4888-8888-888888888888';
    routes[`GET /api/artists/${other}`] = {
      status: 200,
      body: {
        userId: other, username: 'reef', displayName: 'Reef', bio: '', acceptingCommissions: true, defaultUpdateDays: 7,
        gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, createdAt: USER.createdAt, updatedAt: USER.createdAt,
        showcase: { mediums: [], tags: [], portfolioSamples: [], socialLinks: [] },
        tiers: [{ id: TIER, artistId: other, title: 'Bust', description: 'A bust.', mediumSummary: 'Digital', basePriceCents: 2500, estimatedTurnaroundDays: 7, updateIntervalDays: 3, maxRevisions: 1, isActive: true }],
      },
    };
    window.location.hash = `#/artist/${other}?tier=${TIER}`;
    render(<App />);
    const brief = await screen.findByLabelText('Tell Reef about your idea');
    expect(brief).toHaveAttribute('maxLength', '300');
    expect(brief).toHaveClass('fixed', 'rows-4');
    fireEvent.input(brief, { target: { value: 'b'.repeat(420) } }); // clamped like a paste
    expect(brief.value).toHaveLength(300);
    expect(screen.getByText(/^300 \/ 300/)).toBeInTheDocument();
    fireEvent.keyDown(brief, { key: 'x' });
    expect(screen.getByText(MSG)).toBeInTheDocument();
  });

  test('any other capped field behaves the same (display name, 100), and repeated presses restart the shake', async () => {
    signedIn();
    window.location.hash = '#/settings';
    render(<App />);
    const name = await screen.findByLabelText('Display name');
    fireEvent.input(name, { target: { value: 'D'.repeat(100) } });
    fireEvent.keyDown(name, { key: 'x' });
    expect(name).toHaveAttribute('data-limit-shake');
    expect(screen.getByText(MSG)).toBeInTheDocument();
    const removeSpy = jest.spyOn(name, 'removeAttribute');
    await new Promise((r) => setTimeout(r, 60)); // past the one-key de-duplication window
    fireEvent.keyDown(name, { key: 'y' });
    expect(removeSpy).toHaveBeenCalledWith('data-limit-shake'); // restarted, not ignored
    expect(name).toHaveAttribute('data-limit-shake');
    fireEvent.keyDown(name, { key: 'z', ctrlKey: true }); // shortcuts are fine
    fireEvent.input(name, { target: { value: 'Short' } });
    expect(screen.queryByText(MSG)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Sketch-first deposits, reference pictures, revision minimum, seller-only blocks
// ---------------------------------------------------------------------------
describe('sketch-first orders and reference pictures', () => {
  const CLIENT_ID = '77777777-7777-4777-8777-777777777777';
  const DATA_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ';
  const PNG = (name = 'ref.png') => new File([new Uint8Array(64)], name, { type: 'image/png' });
  afterEach(() => jest.restoreAllMocks());

  test('the client cannot pay the deposit until the artist has posted the initial sketch', async () => {
    signedIn();
    serveOrder(() => order(), []);
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const pay = await screen.findByRole('button', { name: 'Pay Deposit (50%)' });
    expect(pay).toBeDisabled();
    expect(screen.getByText('Waiting for the initial sketch')).toBeInTheDocument();
    expect(pay).toHaveAccessibleDescription(/posts a watermarked sketch first/i);
    expect(screen.getByText(/initial sketch shows up here/i)).toBeInTheDocument();
    expect(screen.queryByText('Send Revision / Feedback Note')).not.toBeInTheDocument();
    expect(screen.getByText('Accepted when the deposit is paid')).toBeInTheDocument();
  });

  test('once the sketch is posted the deposit opens and paying it starts the full piece', async () => {
    signedIn();
    let current = order();
    serveOrder(() => current);
    routes[`POST /api/orders/${ORDER_ID}/pay-deposit`] = () => {
      current = order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true });
      return { status: 200, body: current };
    };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    expect(await screen.findByText('Like the sketch?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pay Deposit (50%)' })).toBeEnabled();
  });

  test('the artist uploads the initial sketch before the deposit; it is watermarked and downsized first', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    serveOrder(() => order({ clientId: CLIENT_ID, artistId: USER.id }), []);
    const preview = jest.spyOn(imagesModule, 'fileToSketchPreview').mockResolvedValue(DATA_JPEG);
    routes[`POST /api/orders/${ORDER_ID}/updates`] = { status: 201, body: {} };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);

    expect(await screen.findByText('Post the initial sketch')).toBeInTheDocument();
    expect(screen.getByText('Post the Initial Sketch')).toBeInTheDocument();
    expect(screen.getAllByRole('radio')).toHaveLength(1); // only a sketch before the deposit
    expect(screen.getByRole('radio', { name: 'Sketch' })).toBeChecked();
    expect(screen.queryByLabelText(/preview image link/i)).not.toBeInTheDocument(); // the watermark can't be skipped
    userEvent.type(screen.getByLabelText('Notes for the commissioner'), 'First pass at the pose.');
    expect(screen.getByRole('button', { name: 'Post sketch' })).toBeDisabled();

    userEvent.upload(screen.getByLabelText('Upload a sketch or WIP picture'), PNG('sketch.png'));
    expect(await screen.findByAltText('Watermarked preview to post')).toHaveAttribute('src', DATA_JPEG);
    expect(preview).toHaveBeenCalledTimes(1);
    userEvent.click(screen.getByRole('button', { name: 'Post sketch' }));
    await screen.findByText('Your update was posted.');
    const sent = calls.find((c) => c.method === 'POST' && c.pathname.endsWith('/updates'));
    expect(sent.body).toEqual({ updateType: 'SKETCH', notes: 'First pass at the pose.', previewAssetUrl: DATA_JPEG });
  });

  test('a revision note takes up to 5 reference pictures from links or files, with remove buttons', async () => {
    signedIn();
    serveOrder(() => order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }));
    jest.spyOn(imagesModule, 'fileToReferenceImage').mockResolvedValue(DATA_JPEG);
    routes[`POST /api/orders/${ORDER_ID}/updates`] = { status: 201, body: {} };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const link = await screen.findByLabelText('Or add a picture by its web address');
    const add = (url) => {
      userEvent.clear(link);
      userEvent.type(link, url);
      userEvent.click(screen.getByRole('button', { name: 'Add' }));
    };

    add('http://plain.example.com/a.png');
    expect(screen.getByRole('alert')).toHaveTextContent('Use a web address that starts with https://');
    for (let i = 1; i <= 4; i += 1) add(`https://img.example.com/${i}.png`);
    expect(screen.getByText('4 of 5 pictures added.')).toBeInTheDocument();

    // Two files but room for one: the first is added, the other is left out with a note.
    userEvent.upload(screen.getByLabelText('Upload reference pictures'), [PNG('a.png'), PNG('b.png')]);
    expect(await screen.findByText(/Only 5 pictures fit in one note, so 1 was left out/)).toBeInTheDocument();
    expect(screen.getByText(/That’s the limit: 5 of 5 pictures/)).toBeInTheDocument();
    expect(link).toBeDisabled();
    expect(screen.getByLabelText('Upload reference pictures')).toBeDisabled();
    expect(within(screen.getByRole('list', { name: 'Chosen reference pictures' })).getAllByRole('img')).toHaveLength(5);

    userEvent.click(screen.getByRole('button', { name: 'Remove reference picture 2' }));
    expect(screen.getByText('4 of 5 pictures added.')).toBeInTheDocument();
    expect(link).toBeEnabled();

    userEvent.type(screen.getByLabelText('What would you like changed?'), 'Warmer background, please.');
    userEvent.click(screen.getByRole('button', { name: 'Send note (uses 1 of 3 left)' }));
    await screen.findByText('Your note was sent to the artist.');
    const sent = calls.find((c) => c.method === 'POST' && c.pathname.endsWith('/updates'));
    expect(sent.body).toEqual({
      updateType: 'REVISION_NOTE',
      notes: 'Warmer background, please.',
      referenceImages: ['https://img.example.com/1.png', 'https://img.example.com/3.png', 'https://img.example.com/4.png', DATA_JPEG],
    });
  });

  test('the progress board shows uploaded previews in place and each reference picture', async () => {
    signedIn();
    serveOrder(() => order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }), [
      { ...SKETCH_UPDATE, previewAssetUrl: DATA_JPEG },
      { ...SKETCH_UPDATE, id: '68686868-6868-4868-8868-686868686868', authorId: USER.id, updateType: 'REVISION_NOTE', notes: 'Like these, please.', referenceImages: ['https://img.example.com/r.png', DATA_JPEG, SCRIPT_URL] },
    ]);
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    expect(await screen.findByAltText('Sketch preview')).toHaveAttribute('src', DATA_JPEG);
    expect(screen.getByRole('button', { name: 'View Reference picture 1 of 3 full size' })).toContainElement(screen.getByAltText('Reference picture 1 of 3'));
    expect(screen.getByAltText('Reference picture 2 of 3')).toHaveAttribute('src', DATA_JPEG);
    expect(screen.queryByAltText('Reference picture 3 of 3')).not.toBeInTheDocument(); // unsafe: not shown
  });

  test('tiers include at least one revision', () => {
    expect(tierProblem({ ...EMPTY_TIER, revisions: 0 })).toBe('Every tier includes at least 1 revision.');
    expect(tierProblem({ ...EMPTY_TIER, revisions: '' })).toBe('Every tier includes at least 1 revision.');
    expect(tierProblem({ ...EMPTY_TIER, revisions: 1 })).toBe('');
    expect(draftFromTier({ title: 'Old', description: 'x', mediumSummary: 'x', basePriceCents: 500, estimatedTurnaroundDays: 5, updateIntervalDays: 2, maxRevisions: 0 }).revisions).toBe(1);
  });
});

describe('seller-only is blocked while purchases are open', () => {
  const artistDetail = {
    userId: USER.id, username: USER.username, displayName: USER.displayName, bio: 'I paint crabs.', acceptingCommissions: true,
    defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, tiers: [],
    createdAt: USER.createdAt, updatedAt: USER.createdAt, showcase: { mediums: [], tags: [], portfolioSamples: [], socialLinks: [] },
  };
  const BLOCKED = {
    status: 409,
    body: {
      error: {
        code: 'CONFLICT',
        message: 'You can switch to seller-only once your own purchases are wrapped up.',
        details: [
          { field: 'sellerOnly', issue: 'UNPAID_DEPOSIT: you have 1 order waiting for a deposit. Cancel unpaid deposit orders first.' },
          { field: 'sellerOnly', issue: 'ACTIVE_DISPUTE: 1 order has a dispute with the Crab Court. Wait until it is resolved.' },
        ],
      },
    },
  };

  test('sellerOnlyBlockReasons turns the 409 details into friendly reasons', () => {
    const err = new ApiError(409, 'CONFLICT', 'x', BLOCKED.body.error.details);
    expect(sellerOnlyBlockReasons(err)).toEqual([
      'You have orders waiting for a deposit. Cancel those unpaid orders first.',
      'One of your orders has a dispute with the Crab Court. Wait until it is resolved.',
    ]);
    expect(sellerOnlyBlockReasons(new ApiError(409, 'CONFLICT', 'x', [{ field: 'bio', issue: 'x' }]))).toEqual([]);
    expect(sellerOnlyBlockReasons(new ApiError(422, 'VALIDATION_ERROR', 'x', BLOCKED.body.error.details))).toEqual([]);
  });

  test('settings explains why the switch was refused and keeps the account as it was', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    routes[`GET /api/artists/${USER.id}`] = { status: 200, body: artistDetail };
    routes[`PATCH /api/artists/${USER.id}`] = BLOCKED;
    window.location.hash = '#/settings?section=artist';
    render(<App />);
    userEvent.click(await screen.findByLabelText('Seller-only account (Artist only)'));
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    const alert = await screen.findByText('You can’t switch to seller-only yet.');
    const box = alert.closest('[role="alert"]');
    expect(within(box).getByText('You have orders waiting for a deposit. Cancel those unpaid orders first.')).toBeInTheDocument();
    expect(within(box).getByText('One of your orders has a dispute with the Crab Court. Wait until it is resolved.')).toBeInTheDocument();
    expect(within(box).getByText(/bought orders stay in My Orders/)).toBeInTheDocument();
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument();

    userEvent.click(screen.getByLabelText('Seller-only account (Artist only)')); // changing the choice clears it
    expect(screen.queryByText('You can’t switch to seller-only yet.')).not.toBeInTheDocument();
  });
});

describe('random picks shuffle', () => {
  afterEach(() => jest.restoreAllMocks());

  test('Shuffle swaps the cards in place: the row keeps its scroll position', async () => {
    const pool = Array.from({ length: 6 }, (_, i) => ({
      userId: `${String(i).padStart(8, 'c')}-cccc-4ccc-8ccc-cccccccccccc`, username: `crab${i}`, displayName: `Crab ${i}`, bio: 'Crabs.',
      acceptingCommissions: true, defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: i, portfolioDocId: null, startingPriceCents: 2500,
    }));
    routes['GET /api/artists'] = { status: 200, body: { items: pool, pagination: { page: 1, limit: 100, totalItems: pool.length, totalPages: 1 } } };
    render(<App />);
    const heading = await screen.findByRole('heading', { name: 'Random picks' });
    await waitFor(() => expect(heading.closest('section').querySelector('.carousel-track')).toBeInTheDocument());
    const track = heading.closest('section').querySelector('.carousel-track');
    let left = 1200; // the visitor scrolled to the middle of the row
    const writes = [];
    Object.defineProperty(track, 'scrollLeft', { configurable: true, get: () => left, set: (v) => { writes.push(v); left = v; } });
    Object.defineProperty(track, 'scrollWidth', { configurable: true, get: () => 2400 });
    Object.defineProperty(track, 'clientWidth', { configurable: true, get: () => 800 });
    fireEvent.scroll(track);
    const before = within(track).getAllByRole('listitem').map((li) => li.textContent).sort();

    const shuffle = within(heading.closest('section')).getByRole('button', { name: 'Shuffle' });
    userEvent.click(shuffle);
    userEvent.click(shuffle);
    await waitFor(() => expect(within(track).getAllByRole('listitem')).toHaveLength(before.length));
    expect(heading.closest('section').querySelector('.carousel-track')).toBe(track); // same row element
    expect(left).toBe(1200);
    expect(writes).not.toContain(0); // never sent back to the first card
  });
});

test('the home hero has a looping parade of four different crabs, hidden from screen readers', async () => {
  const { container } = render(<App />);
  await screen.findByRole('heading', { name: 'By artists, for artists' });
  const parade = container.querySelector('.crab-parade');
  expect(parade).toHaveAttribute('aria-hidden', 'true');
  const symbols = [...parade.querySelectorAll('symbol')].map((el) => el.id);
  expect(symbols).toEqual(['parade-coral', 'parade-scuttle', 'parade-wave', 'parade-cozy']);
  const sets = parade.querySelectorAll('.parade-set');
  expect(sets).toHaveLength(2); // two identical sets make the loop seamless
  expect(sets[0].innerHTML).toBe(sets[1].innerHTML);
  const used = [...sets[0].querySelectorAll('use')].map((u) => u.getAttribute('href'));
  expect(new Set(used)).toEqual(new Set(symbols.map((id) => `#${id}`)));
  expect(container.querySelector('.hero-crabs')).not.toBeInTheDocument();
});

// ---------------------------------------------------------------------------
// Full-view lightbox
// ---------------------------------------------------------------------------
describe('image lightbox', () => {
  const DATA_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ';

  test('order pictures open full size with their notes; Escape closes only the lightbox and focus returns', async () => {
    signedIn();
    serveOrder(() => order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }), [
      { ...SKETCH_UPDATE, previewAssetUrl: DATA_JPEG, notes: 'Watermarked first pass.' },
      { ...SKETCH_UPDATE, id: '68686868-6868-4868-8868-686868686868', authorId: USER.id, updateType: 'REVISION_NOTE', notes: 'Like these, please.', referenceImages: ['https://img.example.com/r.png'] },
    ]);
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);

    const sketch = await screen.findByRole('button', { name: 'View Sketch preview full size' });
    userEvent.click(sketch);
    const box = screen.getByRole('dialog', { name: 'Sketch preview, full view' });
    expect(within(box).getByRole('img')).toHaveAttribute('src', DATA_JPEG); // the watermarked preview, as posted
    expect(within(box).getByRole('img')).toHaveClass('lightbox-img');
    expect(within(box).getByText('Watermarked first pass.')).toBeInTheDocument();
    expect(within(box).getByRole('button', { name: 'Close full view' })).toHaveFocus();

    userEvent.keyboard('{esc}');
    expect(screen.queryByRole('dialog', { name: /full view/ })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /order details/i })).toBeInTheDocument(); // the drawer stays open
    expect(window.location.hash).toBe(`#/orders/${ORDER_ID}`);
    expect(sketch).toHaveFocus();

    userEvent.click(screen.getByRole('button', { name: 'View Reference picture 1 of 1 full size' }));
    const ref = screen.getByRole('dialog', { name: 'Reference picture 1 of 1, full view' });
    expect(within(ref).getByRole('img')).toHaveAttribute('src', 'https://img.example.com/r.png');
    fireEvent.mouseDown(ref); // a click on the picture itself keeps it open
    expect(screen.getByRole('dialog', { name: /full view/ })).toBeInTheDocument();
    fireEvent.mouseDown(document.querySelector('.lightbox-root')); // the backdrop closes it
    expect(screen.queryByRole('dialog', { name: /full view/ })).not.toBeInTheDocument();

    userEvent.click(screen.getByRole('button', { name: 'View Sketch preview full size' }));
    userEvent.click(screen.getByRole('button', { name: 'Close full view' }));
    expect(screen.queryByRole('dialog', { name: /full view/ })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /order details/i })).toBeInTheDocument();
  });

  test('portfolio pieces open with their title and medium; unsafe images are not clickable', () => {
    render(
      <LightboxProvider>
        <PortfolioPiece sample={{ title: 'Tea crab', medium: 'Gouache', imageUrl: 'https://img.example.com/tea.png' }} />
        <PortfolioPiece sample={{ title: 'Bad', medium: 'Ink', imageUrl: SCRIPT_URL }} />
      </LightboxProvider>,
    );
    userEvent.click(screen.getByRole('button', { name: 'View Tea crab full size' }));
    const box = screen.getByRole('dialog', { name: 'Tea crab, full view' });
    expect(within(box).getByRole('img', { name: 'Tea crab' })).toHaveAttribute('src', 'https://img.example.com/tea.png');
    expect(within(box).getByText('Gouache')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View Bad full size' })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Near-real-time order sync
// ---------------------------------------------------------------------------
describe('order background refresh', () => {
  const NOTE = { ...SKETCH_UPDATE, id: '69696969-6969-4969-8969-696969696969', notes: 'Here is the lineart.', updateType: 'WIP_PROGRESS', createdAt: '2026-11-22T00:00:00.000Z' };
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });
  const tick = () => act(async () => {
    jest.advanceTimersByTime(ORDER_POLL_MS);
  });

  test('the other party’s new update appears without a reload; quiet ticks only re-read the order', async () => {
    signedIn();
    let current = order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true, updatesCount: 1 });
    let updates = [SKETCH_UPDATE];
    routes['GET /api/orders'] = () => ({ status: 200, body: { ...EMPTY_PAGE, items: [current] } });
    routes[`GET /api/orders/${ORDER_ID}`] = () => ({ status: 200, body: current });
    routes[`GET /api/orders/${ORDER_ID}/updates`] = () => ({ status: 200, body: { orderId: ORDER_ID, ...EMPTY_PAGE, items: updates } });
    routes[`GET /api/orders/${ORDER_ID}/dispute`] = { status: 200, body: { orderId: ORDER_ID, items: [] } };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    await screen.findByText('Initial sketch');
    const updateReads = () => calls.filter((c) => c.pathname.endsWith('/updates') && c.method === 'GET').length;
    const before = updateReads();

    await tick(); // nothing changed: one cheap order read, no full reload
    await waitFor(() => expect(calls.filter((c) => c.pathname === `/api/orders/${ORDER_ID}`).length).toBeGreaterThan(1));
    expect(updateReads()).toBe(before);

    updates = [SKETCH_UPDATE, NOTE]; // the artist posts a WIP elsewhere
    current = { ...current, updatesCount: 2, updatedAt: '2026-11-22T00:00:00.000Z' };
    await tick();
    expect(await screen.findByText('Here is the lineart.')).toBeInTheDocument();
    expect(calls.every((c) => c.credentials === 'include')).toBe(true); // the normal session cookie, nothing new
  });

  test('a draft being typed is never wiped: news waits until the field is left, or "Show it now"', async () => {
    signedIn();
    let current = order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true, updatesCount: 1 });
    serveOrder(() => current);
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const note = await screen.findByLabelText('What would you like changed?');
    userEvent.click(note);
    userEvent.type(note, 'Could the crab wave?');

    // The artist opens a dispute: applying it now would remove the feedback form.
    current = { ...current, status: 'DISPUTED', hasActiveDispute: true, updatedAt: '2026-11-23T00:00:00.000Z' };
    await tick();
    expect(await screen.findByText(/new activity on this order/i)).toBeInTheDocument();
    expect(note).toHaveValue('Could the crab wave?');
    expect(note).toHaveFocus();
    await tick();
    expect(screen.getByLabelText('What would you like changed?')).toHaveValue('Could the crab wave?');

    userEvent.click(screen.getByRole('button', { name: 'Show it now' }));
    expect(await screen.findByText('The Crab Court is reviewing the dispute')).toBeInTheDocument();
    expect(screen.queryByText(/new activity on this order/i)).not.toBeInTheDocument();
  });

  test('changes that keep the forms in place apply even with an unsent draft', async () => {
    signedIn();
    let current = order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true, updatesCount: 1 });
    serveOrder(() => current);
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const note = await screen.findByLabelText('What would you like changed?');
    userEvent.type(note, 'Warmer colors');
    note.blur(); // a draft, but not typing right now

    current = { ...current, revisionsUsed: 1, updatedAt: '2026-11-23T00:00:00.000Z' };
    await tick();
    await waitFor(() => expect(screen.getAllByText('1 / 3 revisions used').length).toBeGreaterThan(0));
    expect(screen.getByLabelText('What would you like changed?')).toHaveValue('Warmer colors');
  });
});

// ---------------------------------------------------------------------------
// Final piece: upload, watermarked preview, gated download
// ---------------------------------------------------------------------------
describe('final piece upload and gated download', () => {
  const CLIENT_ID = '77777777-7777-4777-8777-777777777777';
  const DATA_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ';
  const DATA_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  const SHA = 'c'.repeat(64);
  const FILE_META = { mimeType: 'image/png', byteSize: 2097152, width: 2400, height: 1800 };
  const deliverable = (overrides = {}) => ({
    id: '88888888-8888-4888-8888-888888888888',
    orderId: ORDER_ID,
    uploadedByArtistId: ARTIST_ID,
    watermarkPreviewUrl: DATA_JPEG,
    unlocked: false,
    finalAssetKey: null,
    finalFileSha256: null,
    finalAssetUrl: null,
    finalFile: null,
    releasedAt: null,
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:00:00.000Z',
    ...overrides,
  });
  const serveDelivered = (orderOverrides, deliv) => {
    serveOrder(() => order({ depositPaid: true, sketchApproved: true, deliverable: deliv, ...orderOverrides }));
    routes[`GET /api/orders/${ORDER_ID}/deliverable`] = { status: 200, body: deliv };
  };
  let created;
  let revoked;
  beforeEach(() => {
    created = 0;
    revoked = [];
    URL.createObjectURL = jest.fn(() => `blob:${window.location.origin}/final-${(created += 1)}`);
    URL.revokeObjectURL = jest.fn((u) => revoked.push(u));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    // Testing Library unmounts after this hook, so keep harmless stand-ins.
    URL.createObjectURL = () => 'blob:null/x';
    URL.revokeObjectURL = () => {};
  });

  test('the artist uploads the final file: no manual link, path or checksum; the preview is watermarked automatically', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    serveOrder(() => order({ clientId: CLIENT_ID, artistId: USER.id, status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }));
    const prep = jest.spyOn(imagesModule, 'fileToFinalPiece').mockResolvedValue({ original: DATA_PNG, preview: DATA_JPEG, name: 'final.png', size: 2097152, type: 'image/png' });
    routes[`POST /api/orders/${ORDER_ID}/deliverable`] = { status: 201, body: deliverable() };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);

    const input = await screen.findByLabelText('Upload the final artwork');
    expect(input).toHaveAttribute('accept', 'image/png,image/jpeg,image/webp,image/gif');
    expect(screen.getByRole('radio', { name: 'Upload the final file' })).toBeChecked();
    expect(screen.queryByLabelText(/location in storage/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/SHA-256/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/watermarked preview link/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit final piece' })).toBeDisabled();

    userEvent.upload(input, new File([new Uint8Array(64)], 'final.png', { type: 'image/png' }));
    expect(await screen.findByAltText('Watermarked preview of the final piece to submit')).toHaveAttribute('src', DATA_JPEG);
    expect(prep).toHaveBeenCalledTimes(1);
    expect(screen.getByText('final.png')).toBeInTheDocument();
    expect(screen.getByText(/2 MB/)).toBeInTheDocument();

    userEvent.click(screen.getByRole('button', { name: 'Submit final piece' }));
    await screen.findByText(/Final piece submitted/);
    const sent = calls.find((c) => c.method === 'POST' && c.pathname.endsWith('/deliverable'));
    expect(sent.body).toEqual({ watermarkPreviewUrl: DATA_JPEG, finalImage: DATA_PNG });
  });

  test('link mode needs an https link and a preview; it sends finalAssetUrl instead of a file', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    serveOrder(() => order({ clientId: CLIENT_ID, artistId: USER.id, status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }));
    routes[`POST /api/orders/${ORDER_ID}/deliverable`] = { status: 201, body: deliverable() };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);

    userEvent.click(await screen.findByRole('radio', { name: 'Use a link' }));
    const link = screen.getByLabelText('Private link to the final file');
    userEvent.type(link, 'http://files.example.com/final.png');
    expect(screen.getByRole('alert')).toHaveTextContent('Use a private link that starts with https://');
    userEvent.clear(link);
    userEvent.type(link, 'https://files.example.com/final.png');
    const submit = screen.getByRole('button', { name: 'Submit final piece' });
    expect(submit).toBeDisabled(); // still needs a preview
    userEvent.type(screen.getByLabelText('Or a watermarked preview link'), 'https://cdn.example.com/wm.jpg');
    expect(submit).toBeEnabled();
    userEvent.click(submit);
    await screen.findByText(/Final piece submitted/);
    const sent = calls.find((c) => c.method === 'POST' && c.pathname.endsWith('/deliverable'));
    expect(sent.body).toEqual({ watermarkPreviewUrl: 'https://cdn.example.com/wm.jpg', finalAssetUrl: 'https://files.example.com/final.png' });
  });

  test('before the final payment the client sees only the watermarked preview and the file is never requested', async () => {
    signedIn();
    serveDelivered({ status: 'AWAITING_FINAL_PAYMENT' }, deliverable());
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    expect(await screen.findByText('Locked until the final payment')).toBeInTheDocument();
    expect(screen.getByAltText('Watermarked preview of the final piece')).toHaveAttribute('src', DATA_JPEG);
    expect(screen.getByText('The full file appears here after the final payment.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download final file' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.pathname.endsWith('/deliverable/file'))).toBe(false);
  });

  test('the artist sees their own unwatermarked piece before payment, with a note on what the commissioner sees', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    serveDelivered(
      { clientId: CLIENT_ID, artistId: USER.id, status: 'AWAITING_FINAL_PAYMENT' },
      deliverable({ finalAssetKey: `uploads/orders/${ORDER_ID}/final.png`, finalFileSha256: SHA, finalFile: FILE_META }),
    );
    routes[`GET /api/orders/${ORDER_ID}/deliverable/file`] = { status: 200, blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }) };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);

    const full = await screen.findByAltText('Final piece, full resolution');
    expect(full.getAttribute('src')).toMatch(/^blob:http:\/\/localhost\/final-\d+$/);
    expect(screen.getByText(/Your final piece, as uploaded/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download final file' })).toHaveAttribute('download', `crabink-order-${ORDER_ID.slice(0, 8)}-final.png`);
    expect(screen.getByRole('button', { name: 'View Final piece, full resolution full size' })).toBeInTheDocument();

    // No "locked" badge for the artist, and the storage key stays out of the page.
    expect(screen.queryByText('Locked until the final payment')).not.toBeInTheDocument();
    expect(screen.getByText('Awaiting the final payment')).toBeInTheDocument();
    expect(screen.queryByText(/uploads\/orders\//)).not.toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(
      'The watermarked preview is shown to the commissioner until they pay the remaining 50% balance ($25.00). Once paid, the full file unlocks for them.',
    );
    // The watermarked version is tucked away, not forced on the artist.
    const peek = screen.getByText('See what the commissioner sees');
    expect(peek.closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText(`SHA-256: ${SHA}`)).toBeInTheDocument();
  });

  test('once the commissioner pays, the artist sees "Paid in full"', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    serveDelivered(
      { clientId: CLIENT_ID, artistId: USER.id, status: 'COMPLETED', finalPaid: true },
      deliverable({ unlocked: true, finalFileSha256: SHA, finalFile: FILE_META }),
    );
    routes[`GET /api/orders/${ORDER_ID}/deliverable/file`] = { status: 200, blob: new Blob([new Uint8Array([1])], { type: 'image/png' }) };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    expect(await screen.findByText('Paid in full')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(/unlocked for them too/);
    expect(screen.queryByText('See what the commissioner sees')).not.toBeInTheDocument();
    expect(await screen.findByAltText('Final piece, full resolution')).toBeInTheDocument();
  });

  test('an admin viewing a paid order is not offered the private file', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'ADMIN' } } };
    serveDelivered(
      { clientId: CLIENT_ID, artistId: ARTIST_ID, status: 'COMPLETED', finalPaid: true },
      deliverable({ unlocked: true, finalFileSha256: SHA, finalFile: FILE_META }),
    );
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    expect(await screen.findByText('Only the commissioner and the artist can open the final file.')).toBeInTheDocument();
    expect(calls.some((c) => c.pathname.endsWith('/deliverable/file'))).toBe(false);
  });

  test('after the final payment the client views the full file in the lightbox and downloads it; the blob URL is released', async () => {
    signedIn();
    const deliv = deliverable({ unlocked: true, finalAssetKey: `uploads/orders/${ORDER_ID}/final.png`, finalFileSha256: SHA, finalFile: FILE_META });
    serveDelivered({ status: 'COMPLETED', finalPaid: true }, deliv);
    routes[`GET /api/orders/${ORDER_ID}/deliverable/file`] = { status: 200, blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }) };
    window.location.hash = `#/orders/${ORDER_ID}`;
    const { unmount } = render(<App />);

    const full = await screen.findByAltText('Final piece, full resolution');
    expect(full.getAttribute('src')).toMatch(/^blob:http:\/\/localhost\/final-\d+$/);
    const fileCall = calls.find((c) => c.pathname.endsWith('/deliverable/file'));
    expect(fileCall.credentials).toBe('include');
    const download = screen.getByRole('link', { name: 'Download final file' });
    expect(download).toHaveAttribute('download', `crabink-order-${ORDER_ID.slice(0, 8)}-final.png`);
    expect(download.getAttribute('href')).toBe(full.getAttribute('src'));
    expect(screen.getByText(`SHA-256: ${SHA}`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check download access' })).not.toBeInTheDocument();

    userEvent.click(screen.getByRole('button', { name: 'View Final piece, full resolution full size' }));
    const dialog = await screen.findByRole('dialog', { name: 'Final piece, full view' });
    expect(within(dialog).getByRole('img')).toHaveAttribute('src', full.getAttribute('src'));

    unmount();
    expect(revoked).toContain(full.getAttribute('src'));
  });

  test('a refused file download shows the reason and a retry', async () => {
    signedIn();
    serveDelivered({ status: 'COMPLETED', finalPaid: true }, deliverable({ unlocked: true, finalFile: FILE_META, finalFileSha256: SHA }));
    routes[`GET /api/orders/${ORDER_ID}/deliverable/file`] = fail(403, 'FORBIDDEN');
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    expect(await screen.findByText(/The final file could not be loaded/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  test('safeImageSrc accepts only this page’s own blob: URLs', () => {
    expect(safeImageSrc(`blob:${window.location.origin}/abc`)).toBe(`blob:${window.location.origin}/abc`);
    expect(safeImageSrc('blob:https://evil.example.com/abc')).toBeNull();
    expect(safeImageSrc('blob:null/abc')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// "Pay final balance ↑" jump link
// ---------------------------------------------------------------------------
describe('pay final balance jump link', () => {
  const CLIENT_ID = '77777777-7777-4777-8777-777777777777';
  const delivered = (overrides = {}) => order({ status: 'AWAITING_FINAL_PAYMENT', depositPaid: true, sketchApproved: true, ...overrides });
  afterEach(() => {
    delete window.HTMLElement.prototype.scrollIntoView;
  });

  test('the commissioner can jump from the bottom of Order details back to Pay Final Balance', async () => {
    signedIn();
    serveOrder(() => delivered());
    const scrolled = [];
    window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(opts) { scrolled.push({ el: this, opts }); };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);

    const jump = await screen.findByRole('button', { name: 'Pay final balance' });
    const pay = screen.getByRole('button', { name: 'Pay Final Balance' });
    // It sits after the help section, at the bottom of the drawer.
    const help = screen.getByRole('button', { name: 'Need help? Open a Dispute' });
    expect(help.compareDocumentPosition(jump) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    userEvent.click(jump);
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0].el).toBe(pay);
    expect(scrolled[0].opts).toEqual({ behavior: 'smooth', block: 'center' });
    expect(pay).toHaveFocus();
    expect(screen.queryByRole('dialog', { name: 'Checkout' })).not.toBeInTheDocument(); // it only scrolls
  });

  test('hidden for the artist and once the final balance is paid', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    serveOrder(() => delivered({ clientId: CLIENT_ID, artistId: USER.id }));
    window.location.hash = `#/orders/${ORDER_ID}`;
    const { unmount } = render(<App />);
    expect(await screen.findByText('Waiting for the final payment')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pay final balance' })).not.toBeInTheDocument();
    unmount();

    signedIn();
    serveOrder(() => order({ status: 'COMPLETED', depositPaid: true, sketchApproved: true, finalPaid: true }));
    render(<App />);
    expect(await screen.findByText('All done')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pay final balance' })).not.toBeInTheDocument();
  });
});

describe('account funds', () => {
  const wallet = (overrides = {}) => ({
    balanceCents: 0,
    currency: 'USD',
    canAddFunds: true,
    minTopUpCents: 100,
    maxTopUpCents: 100000,
    maxBalanceCents: 1000000,
    ...overrides,
  });
  const txPage = (items) => ({ items, pagination: { page: 1, limit: 20, totalItems: items.length, totalPages: items.length ? 1 : 0 } });
  const tx = (overrides = {}) => ({
    id: '88888888-8888-4888-8888-888888888888',
    kind: 'PAYOUT',
    stage: 'DEPOSIT',
    method: null,
    amountCents: 2500,
    balanceChangeCents: 2500,
    orderId: ORDER_ID,
    pieceTitle: 'Bust sketch',
    counterpartyName: 'Coral',
    paymentReference: 'CRAB-DEMO-DEP-ABCDEFGH',
    createdAt: '2026-11-22T00:00:00.000Z',
    ...overrides,
  });
  /** Serves POST /api/wallet/top-ups, adding to `state.balance`. */
  const serveTopUps = (state) => {
    routes['GET /api/wallet'] = () => ({ status: 200, body: wallet({ balanceCents: state.balance }) });
    routes['POST /api/wallet/top-ups'] = () => {
      const { amountCents } = calls[calls.length - 1].body;
      state.balance += amountCents;
      return {
        status: 201,
        body: { wallet: wallet({ balanceCents: state.balance }), transaction: tx({ kind: 'TOP_UP', stage: null, method: 'CARD', orderId: null, amountCents, balanceChangeCents: amountCents }) },
      };
    };
  };

  test('dollarsToCents and topUpProblem read plain dollar amounts only', () => {
    expect(dollarsToCents('12')).toBe(1200);
    expect(dollarsToCents('12.5')).toBe(1250);
    expect(dollarsToCents('$1,000.05')).toBe(100005);
    expect(dollarsToCents('')).toBeNull();
    expect(dollarsToCents('1.234')).toBeNull();
    expect(dollarsToCents('-5')).toBeNull();
    expect(dollarsToCents('1e3')).toBeNull();
    expect(topUpProblem(null)).toMatch(/enter a dollar amount/i);
    expect(topUpProblem(50)).toBe('The smallest top-up is $1.00.');
    expect(topUpProblem(100001)).toBe('You can add up to $1000.00 at a time.');
    expect(topUpProblem(1000)).toBe('');
  });

  test('a seller-only artist sees Earnings & Payouts, but no Add funds or saved cards', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'ARTIST' } } };
    routes['GET /api/wallet'] = { status: 200, body: wallet({ balanceCents: 2500, canAddFunds: false }) };
    routes['GET /api/wallet/transactions'] = { status: 200, body: txPage([tx()]) };
    window.location.hash = '#/funds';
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Earnings & Payouts' })).toBeInTheDocument();
    expect(await screen.findByText('$25.00', { selector: '.funds-amount' })).toBeInTheDocument();
    const ledger = await screen.findByRole('list', { name: 'Earnings and payouts' });
    expect(within(ledger).getByText('Deposit paid out')).toBeInTheDocument();
    expect(within(ledger).getByText(/“Bust sketch” · from Coral/)).toBeInTheDocument();
    expect(within(ledger).getByText('+$25.00')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Add funds' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Saved payment methods' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Quick top-up amounts' })).not.toBeInTheDocument();
    const list = calls.find((c) => c.pathname === '/api/wallet/transactions');
    expect(new URLSearchParams(list.search).get('kind')).toBeNull(); // payouts and any refund taken back
    expect(calls.some((c) => c.pathname === '/api/payment-methods')).toBe(false);
  });

  test('a commissioner picks $10/$20/$50 or a custom amount, then a Luhn-valid card; nothing is added before they confirm', async () => {
    signedIn();
    const state = { balance: 0 };
    serveTopUps(state);
    routes['GET /api/wallet/transactions'] = { status: 200, body: txPage([tx({ kind: 'PAYMENT', method: 'ACCOUNT_FUNDS', balanceChangeCents: -2500, counterpartyName: 'Coral' })]) };
    window.location.hash = '#/funds';
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Activity' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Saved payment methods' })).toBeInTheDocument();
    expect(await screen.findByText('Deposit paid with account funds')).toBeInTheDocument();
    expect(screen.getByText('−$25.00')).toBeInTheDocument();
    const list = calls.find((c) => c.pathname === '/api/wallet/transactions');
    expect(new URLSearchParams(list.search).get('kind')).toBeNull();

    const presets = await screen.findByRole('group', { name: 'Quick top-up amounts' });
    expect(within(presets).getAllByRole('button').map((b) => b.textContent)).toEqual(['+ $10', '+ $20', '+ $50']);
    const topUps = () => calls.filter((c) => c.method === 'POST' && c.pathname === '/api/wallet/top-ups');
    userEvent.click(within(presets).getByRole('button', { name: '+ $20' }));
    expect(within(presets).getByRole('button', { name: '+ $20' })).toHaveAttribute('aria-pressed', 'true');
    expect(topUps()).toHaveLength(0); // picking an amount charges nothing

    // No saved cards: the card form is required and checked before anything is sent.
    const add = screen.getByRole('button', { name: 'Add $20.00' });
    userEvent.click(add);
    expect(await screen.findByText('Enter the card number.')).toBeInTheDocument();
    expect(screen.getByText('Enter the name shown on the card.')).toBeInTheDocument();
    expect(topUps()).toHaveLength(0);

    userEvent.type(screen.getByLabelText('Cardholder name'), 'Sandy Shores');
    userEvent.type(screen.getByLabelText('Card number'), '4242424242424241'); // one digit off: fails Luhn
    userEvent.type(screen.getByLabelText('Expiration date (MM/YY)'), '1230');
    const cvv = screen.getByLabelText('CVV');
    userEvent.type(cvv, '1234'); // a 4th digit is simply dropped
    expect(cvv).toHaveValue('123');
    expect(cvv).toHaveAttribute('type', 'password');
    expect(screen.queryByText('Limit of characters reached')).not.toBeInTheDocument(); // the CVV stays clean
    userEvent.click(add);
    expect(await screen.findByText('That card number does not look right. Check for a typo.')).toBeInTheDocument();
    expect(topUps()).toHaveLength(0);

    userEvent.clear(screen.getByLabelText('Card number'));
    userEvent.type(screen.getByLabelText('Card number'), '4242424242424242');
    userEvent.click(add);
    expect(await screen.findByText('$20.00', { selector: '.funds-amount' })).toBeInTheDocument();
    expect(screen.getByText(/\$20\.00 was added with your Visa •••• 4242/)).toBeInTheDocument();
    const [first] = topUps();
    expect(Object.keys(first.body).sort()).toEqual(['amountCents', 'newCard', 'paymentReference']);
    expect(first.body.amountCents).toBe(2000);
    expect(first.body.paymentReference).toMatch(/^CRAB-DEMO-TOP-[A-Z0-9]{8}$/);
    expect(first.body.newCard).toEqual({ cardType: 'CREDIT', brand: 'VISA', last4: '4242', expMonth: 12, expYear: 2030 });
    expect(screen.getByLabelText('Card number')).toHaveValue(''); // the typed card is cleared

    // Custom amounts: checked first, then paid the same way (Enter confirms).
    const custom = screen.getByLabelText('Custom amount');
    userEvent.type(custom, '0.5');
    userEvent.click(screen.getByRole('button', { name: 'Add $0.50' }));
    expect(screen.getByText('The smallest top-up is $1.00.')).toBeInTheDocument();
    expect(custom).toHaveAttribute('aria-invalid', 'true');
    userEvent.clear(custom);
    userEvent.click(screen.getByRole('radio', { name: 'Debit' }));
    userEvent.click(screen.getByRole('button', { name: 'Use the test card' }));
    userEvent.type(custom, '12.50{enter}');
    expect(await screen.findByText('$32.50', { selector: '.funds-amount' })).toBeInTheDocument();
    expect(topUps().map((c) => c.body.amountCents)).toEqual([2000, 1250]);
    expect(topUps()[1].body.newCard.cardType).toBe('DEBIT');
    expect(custom).toHaveValue('');
  });

  test('a saved card pays by default (only its id is sent); expired cards are not offered; removing it brings back the card form', async () => {
    signedIn();
    const state = { balance: 0 };
    serveTopUps(state);
    const saved = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', cardType: 'CREDIT', brand: 'VISA', last4: '1111', expMonth: 12, expYear: 2099,
      cardholderName: 'Sandy Shores', paymentRef: `pm_${'a'.repeat(32)}`, createdAt: '2026-11-01T00:00:00.000Z',
    };
    const expired = { ...saved, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', brand: 'MASTERCARD', last4: '4444', expMonth: 1, expYear: 2020 };
    routes['GET /api/payment-methods'] = { status: 200, body: { data: [saved, expired] } };
    routes[`DELETE /api/payment-methods/${saved.id}`] = { status: 204 };
    window.location.hash = '#/funds';
    render(<App />);

    const payWith = await screen.findByRole('group', { name: '2. Pay with' });
    expect(within(payWith).getByRole('radio', { name: /Visa •••• 1111/ })).toBeChecked();
    expect(within(payWith).queryByRole('radio', { name: /4444/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Card number')).not.toBeInTheDocument();
    expect(calls.filter((c) => c.pathname === '/api/payment-methods')).toHaveLength(1); // one list for the whole panel

    userEvent.click(within(screen.getByRole('group', { name: 'Quick top-up amounts' })).getByRole('button', { name: '+ $10' }));
    userEvent.click(screen.getByRole('button', { name: 'Add $10.00' }));
    expect(await screen.findByText('$10.00', { selector: '.funds-amount' })).toBeInTheDocument();
    const sent = calls.find((c) => c.method === 'POST' && c.pathname === '/api/wallet/top-ups').body;
    expect(Object.keys(sent).sort()).toEqual(['amountCents', 'paymentReference', 'savedPaymentMethodId']);
    expect(sent.savedPaymentMethodId).toBe(saved.id);

    const list = screen.getByRole('heading', { name: 'Saved payment methods' }).closest('section');
    userEvent.click(within(list).getAllByRole('button', { name: 'Remove' })[0]);
    expect(await screen.findByLabelText('Card number')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: '2. Pay with' })).queryByRole('radio', { name: /1111/ })).not.toBeInTheDocument();
  });

  test('checkout: "Use account funds" blocks a short balance, offers the missing amount, then pays from the balance', async () => {
    signedIn();
    let current = order();
    serveOrder(() => current);
    const state = { balance: 1000 };
    serveTopUps(state);
    routes[`POST /api/orders/${ORDER_ID}/pay-deposit`] = () => {
      current = order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true });
      return { status: 200, body: current };
    };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);

    await openCheckout();
    const dialog = screen.getByRole('dialog', { name: 'Checkout' });
    expect(within(dialog).getByRole('radio', { name: 'Credit card' })).toBeChecked();
    userEvent.click(within(dialog).getByRole('radio', { name: 'Use account funds' }));
    expect(await within(dialog).findByText('Not enough funds — want to add more?')).toBeInTheDocument();
    expect(within(dialog).getByText(/this payment is \$25\.00 and your balance is \$10\.00/i)).toBeInTheDocument();
    expect(dialog.querySelector('#checkout-number')).toBeNull(); // the order's own card form is gone
    const pay = within(dialog).getByRole('button', { name: 'Confirm & Pay $25.00 from balance' });
    expect(pay).toBeDisabled();

    // Picking the missing amount charges nothing yet: the top-up needs a card.
    userEvent.click(within(dialog).getByRole('button', { name: 'Add $15.00 needed' }));
    expect(within(dialog).getByRole('button', { name: 'Add $15.00 needed' })).toHaveAttribute('aria-pressed', 'true');
    expect(calls.some((c) => c.pathname === '/api/wallet/top-ups')).toBe(false);
    userEvent.click(within(dialog).getByRole('button', { name: 'Use the test card' }));
    userEvent.click(within(dialog).getByRole('button', { name: 'Add $15.00' }));
    await waitFor(() => expect(within(dialog).queryByText('Not enough funds — want to add more?')).not.toBeInTheDocument());
    const topUp = calls.find((c) => c.pathname === '/api/wallet/top-ups');
    expect(topUp.body.amountCents).toBe(1500);
    expect(topUp.body.newCard).toEqual(expect.objectContaining({ cardType: 'CREDIT', brand: 'VISA', last4: '4242' }));
    expect(Object.keys(topUp.body.newCard).sort()).toEqual(['brand', 'cardType', 'expMonth', 'expYear', 'last4']); // never the number or CVV
    expect(JSON.stringify(topUp.body)).not.toMatch(/4242 ?4242/);
    expect(within(dialog).getByText(/\$25\.00 comes out of your balance, leaving \$0\.00/)).toBeInTheDocument();
    expect(pay).toBeEnabled();

    userEvent.click(pay);
    expect(await screen.findByText('Deposit received, thank you!')).toBeInTheDocument();
    const sent = calls.find((c) => c.pathname === `/api/orders/${ORDER_ID}/pay-deposit`);
    expect(Object.keys(sent.body).sort()).toEqual(['idempotencyKey', 'paymentReference', 'paymentSource']);
    expect(sent.body.paymentSource).toBe('ACCOUNT_FUNDS');
  });

  test('checkout: a 409 INSUFFICIENT_FUNDS from the server reloads the balance and shows the prompt', async () => {
    signedIn();
    serveOrder(() => order());
    let balance = 5000;
    routes['GET /api/wallet'] = () => ({ status: 200, body: wallet({ balanceCents: balance }) });
    routes[`POST /api/orders/${ORDER_ID}/pay-deposit`] = () => {
      balance = 500; // spent elsewhere meanwhile
      return { status: 409, body: { error: { code: 'INSUFFICIENT_FUNDS', message: 'Not enough funds: this payment is $25.00 and your balance is $5.00.' } } };
    };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);

    await openCheckout();
    const dialog = screen.getByRole('dialog', { name: 'Checkout' });
    userEvent.click(within(dialog).getByRole('radio', { name: 'Use account funds' }));
    userEvent.click(await within(dialog).findByRole('button', { name: 'Confirm & Pay $25.00 from balance' }));
    expect(await within(dialog).findByText('Not enough funds — want to add more?')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Add $20.00 needed' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Checkout' })).toBeInTheDocument();
  });
});

describe('archive and delete orders', () => {
  const done = (overrides = {}) => order({ status: 'COMPLETED', depositPaid: true, finalPaid: true, sketchApproved: true, archived: false, ...overrides });

  test('only completed, cancelled or disputed orders can be archived or deleted', () => {
    expect(SHELVABLE_STATUSES).toEqual(['COMPLETED', 'CANCELLED', 'DISPUTED']);
  });

  test('archive from My Orders, find it under Archived, then restore it', async () => {
    signedIn();
    let archived = false;
    routes['GET /api/orders'] = () => {
      const wantArchived = new URLSearchParams(calls[calls.length - 1].search).get('archived') === 'true';
      return { status: 200, body: { ...EMPTY_PAGE, items: archived === wantArchived ? [done({ archived })] : [] } };
    };
    routes[`PUT /api/orders/${ORDER_ID}/archive`] = () => { archived = true; return { status: 200, body: { orderId: ORDER_ID, archived: true } }; };
    routes[`DELETE /api/orders/${ORDER_ID}/archive`] = () => { archived = false; return { status: 200, body: { orderId: ORDER_ID, archived: false } }; };
    window.location.hash = '#/orders';
    render(<App />);

    const tabs = await screen.findByRole('group', { name: 'Which orders' });
    expect(within(tabs).getByRole('button', { name: 'Active orders' })).toHaveAttribute('aria-pressed', 'true');
    userEvent.click(await screen.findByRole('button', { name: 'Archive' }));
    expect(await screen.findByText('Order archived')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument());
    expect(calls.some((c) => c.method === 'PUT' && c.pathname === `/api/orders/${ORDER_ID}/archive`)).toBe(true);

    userEvent.click(within(tabs).getByRole('button', { name: 'Archived' }));
    expect(within(tabs).getByRole('button', { name: 'Archived' })).toHaveAttribute('aria-pressed', 'true');
    userEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('Order restored')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'DELETE' && c.pathname === `/api/orders/${ORDER_ID}/archive`)).toBe(true);
    expect(calls.some((c) => c.pathname === '/api/orders' && new URLSearchParams(c.search).get('archived') === 'true')).toBe(true);
    expect(await screen.findByText(/no archived orders/i)).toBeInTheDocument();
  });

  test('delete asks first; "Keep it" sends nothing, "Delete for me" removes it', async () => {
    signedIn();
    let gone = false;
    routes['GET /api/orders'] = () => ({ status: 200, body: { ...EMPTY_PAGE, items: gone ? [] : [done({ status: 'CANCELLED', finalPaid: false })] } });
    routes[`DELETE /api/orders/${ORDER_ID}`] = () => { gone = true; return { status: 204 }; };
    window.location.hash = '#/orders';
    render(<App />);

    userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const confirm = screen.getByRole('group', { name: 'Confirm delete' });
    userEvent.click(within(confirm).getByRole('button', { name: 'Keep it' }));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);

    userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    userEvent.click(within(screen.getByRole('group', { name: 'Confirm delete' })).getByRole('button', { name: 'Delete for me' }));
    expect(await screen.findByText('Order deleted')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument());
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.pathname)).toEqual([`/api/orders/${ORDER_ID}`]);
  });

  test('Order details offers "Tidy up" only for closed orders, and a delete there closes the drawer', async () => {
    signedIn();
    let current = order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true });
    serveOrder(() => current);
    window.location.hash = `#/orders/${ORDER_ID}`;
    const { unmount } = render(<App />);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Tidy up' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();
    unmount();

    current = done({ status: 'CANCELLED', finalPaid: false });
    routes[`DELETE /api/orders/${ORDER_ID}`] = { status: 204 };
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const tidy = (await screen.findByRole('heading', { name: 'Tidy up' })).closest('section');
    userEvent.click(within(tidy).getByRole('button', { name: 'Delete' }));
    userEvent.click(within(tidy).getByRole('button', { name: 'Delete for me' }));
    expect(await screen.findByText('Order deleted')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Tidy up' })).not.toBeInTheDocument());
  });
});

describe('settings sidebar and funds', () => {
  const PROFILE_DETAIL = (extra = {}) => ({
    userId: USER.id, username: USER.username, displayName: USER.displayName, bio: 'I paint crabs.', acceptingCommissions: true,
    commissionCap: null, openCommissionsCount: 0, openForCommissions: true,
    defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, tiers: [],
    createdAt: USER.createdAt, updatedAt: USER.createdAt, showcase: { mediums: [], tags: [], portfolioSamples: [], socialLinks: [] },
    ...extra,
  });
  const WALLET = { balanceCents: 1500, currency: 'USD', canAddFunds: true, minTopUpCents: 100, maxTopUpCents: 100000, maxBalanceCents: 1000000 };
  const sections = () => within(screen.getByRole('navigation', { name: 'Settings sections' })).getAllByRole('link').map((a) => a.textContent);

  test('#/funds opens Settings › Funds instead of falling back to Home', async () => {
    expect(parseHash('#/funds')).toEqual({ name: 'settings', id: null, params: { section: 'funds' } });
    signedIn();
    routes['GET /api/wallet'] = { status: 200, body: WALLET };
    window.location.hash = '#/funds';
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Funds', level: 2 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'By artists, for artists' })).not.toBeInTheDocument();
    expect(await screen.findByText('$15.00', { selector: '.funds-amount' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Funds' })).toHaveAttribute('aria-current', 'page');
  });

  test('Account info is the default section; the sidebar switches sections and My Funds left the avatar menu', async () => {
    signedIn();
    routes['GET /api/wallet'] = { status: 200, body: WALLET };
    window.location.hash = '#/settings';
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Account info', level: 2 })).toBeInTheDocument();
    expect(sections()).toEqual(['Account info', 'Funds', 'Notifications']); // no artist profile yet
    expect(screen.getByRole('heading', { name: 'Profile picture' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Account details' })).toBeInTheDocument();
    expect(screen.getByLabelText('Bio')).toHaveClass('fixed'); // resize: none

    userEvent.click(screen.getByRole('link', { name: 'Funds' }));
    expect(await screen.findByRole('heading', { name: 'Add funds' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Quick top-up amounts' })).toBeInTheDocument();
    // Top-ups are paid by card: with no saved cards, the new-card form is ready.
    expect(await screen.findByLabelText('Card number')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/settings?section=funds');

    await openMenu();
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).not.toContain('My Funds');
  });

  test('seller-only artists get Earnings & Payouts without top-ups; admins get no funds section', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'ARTIST' } } };
    routes[`GET /api/artists/${USER.id}`] = { status: 200, body: PROFILE_DETAIL() };
    routes['GET /api/wallet'] = { status: 200, body: { ...WALLET, canAddFunds: false } };
    window.location.hash = '#/settings?section=funds';
    const { unmount } = render(<App />);
    expect(await screen.findByRole('heading', { name: 'Earnings & Payouts', level: 2 })).toBeInTheDocument();
    expect(sections()).toEqual(['Account info', 'Artist details', 'Earnings & Payouts', 'Notifications']);
    expect(await screen.findByRole('heading', { name: 'Payout history' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Add funds' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Saved payment methods' })).not.toBeInTheDocument();
    unmount();
    const before = calls.length;

    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'ADMIN' } } };
    window.location.hash = '#/settings?section=funds';
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Account info', level: 2 })).toBeInTheDocument();
    expect(sections()).toEqual(['Account info', 'Notifications']);
    expect(calls.slice(before).some((c) => c.pathname.startsWith('/api/wallet'))).toBe(false);
  });

  test('an empty display name is refused before anything is sent', async () => {
    signedIn();
    window.location.hash = '#/settings';
    render(<App />);
    const name = await screen.findByLabelText('Display name');
    userEvent.clear(name);
    userEvent.type(name, '   ');
    fireEvent.submit(name.closest('form'));
    expect(await screen.findByText('Display name is empty')).toBeInTheDocument();
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });
});

describe('artist availability and auto-close', () => {
  const PROFILE_DETAIL = (extra = {}) => ({
    userId: USER.id, username: USER.username, displayName: USER.displayName, bio: 'I paint crabs.', acceptingCommissions: true,
    commissionCap: null, openCommissionsCount: 0, openForCommissions: true,
    defaultUpdateDays: 7, gracePeriodDays: 3, completedOrdersCount: 0, portfolioDocId: null, tiers: [],
    createdAt: USER.createdAt, updatedAt: USER.createdAt, showcase: { mediums: [], tags: [], portfolioSamples: [], socialLinks: [] },
    ...extra,
  });
  const patches = () => calls.filter((c) => c.method === 'PATCH' && c.pathname === `/api/artists/${USER.id}`);
  const openSettings = (profile) => {
    signedIn();
    let current = profile;
    routes[`GET /api/artists/${USER.id}`] = () => ({ status: 200, body: current });
    routes[`PATCH /api/artists/${USER.id}`] = () => {
      const body = calls.at(-1).body;
      const cap = body.commissionCap !== undefined ? body.commissionCap : current.commissionCap;
      const accepting = body.acceptingCommissions ?? current.acceptingCommissions;
      current = { ...current, acceptingCommissions: accepting, commissionCap: cap, openForCommissions: accepting && (cap === null || current.openCommissionsCount < cap) };
      return { status: 200, body: current };
    };
    window.location.hash = '#/settings?section=artist';
    render(<App />);
  };

  test('helpers: the limit is a whole number 1..100; availability mirrors the API', () => {
    expect(parseCommissionCap('3')).toBe(3);
    expect(parseCommissionCap(' 100 ')).toBe(100);
    for (const bad of ['0', '101', '2.5', '-1', '', 'abc', '1e2']) expect(parseCommissionCap(bad)).toBeNull();
    expect(availabilityOf({ open: true, cap: null, openCount: 9 })).toBe('taking');
    expect(availabilityOf({ open: true, cap: 3, openCount: 2 })).toBe('taking');
    expect(availabilityOf({ open: true, cap: 3, openCount: 3 })).toBe('at-limit');
    expect(availabilityOf({ open: false, cap: 3, openCount: 0 })).toBe('closed');
    expect(isOpenForCommissions({ acceptingCommissions: true, openForCommissions: false })).toBe(false);
    expect(isOpenForCommissions({ acceptingCommissions: true })).toBe(true); // older cached data
    expect(isAtCommissionLimit({ acceptingCommissions: true, openForCommissions: false })).toBe(true);
  });

  test('open status, the auto-close question and the warning about open commissions', async () => {
    openSettings(PROFILE_DETAIL({ openCommissionsCount: 2 }));
    expect(await screen.findByRole('heading', { name: 'Artist details', level: 2 })).toBeInTheDocument();
    expect(screen.getByLabelText('Open for commissions')).toBeChecked();
    expect(screen.getByText('You’re currently taking commissions')).toBeInTheDocument();
    expect(screen.queryByLabelText(AUTO_CLOSE_QUESTION)).not.toBeInTheDocument();

    const toggle = screen.getByRole('switch', { name: 'Auto-close commissions at a limit' });
    userEvent.click(toggle);
    expect(screen.getByRole('alert')).toHaveTextContent(AUTO_CLOSE_WARNING);
    expect(screen.getByRole('alert')).toHaveTextContent('You have 2 open commissions right now.');
    const limit = screen.getByLabelText(AUTO_CLOSE_QUESTION);
    userEvent.clear(limit);
    userEvent.type(limit, '2');
    // Open commissions count toward the limit: 2 of 2 closes it right away.
    expect(screen.getByText('Commissions are paused: you reached your limit')).toBeInTheDocument();
    expect(screen.getByText(/2 of 2 open commissions/)).toBeInTheDocument();
    userEvent.clear(limit);
    userEvent.type(limit, '3');
    expect(screen.getByText('You’re currently taking commissions')).toBeInTheDocument();
    expect(screen.getByText(/2 of 3 open commissions/)).toBeInTheDocument();

    userEvent.click(screen.getByLabelText('Open for commissions'));
    expect(screen.getByText('You’re not taking commissions right now')).toBeInTheDocument();
    userEvent.click(screen.getByLabelText('Open for commissions'));

    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(patches()).toHaveLength(1);
    expect(patches()[0].body).toMatchObject({ acceptingCommissions: true, commissionCap: 3 });
    // Once saved, the warning (for turning it on) is gone.
    await waitFor(() => expect(screen.queryByText(AUTO_CLOSE_WARNING)).not.toBeInTheDocument());
  });

  test('an invalid limit is refused in place; turning auto-close off sends null; unchanged limits are not resent', async () => {
    openSettings(PROFILE_DETAIL({ commissionCap: 4, openCommissionsCount: 1 }));
    const limit = await screen.findByLabelText(AUTO_CLOSE_QUESTION);
    expect(screen.getByRole('switch', { name: 'Auto-close commissions at a limit' })).toBeChecked();
    expect(limit).toHaveValue(4);
    expect(screen.queryByText(AUTO_CLOSE_WARNING)).not.toBeInTheDocument(); // already active

    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).not.toHaveProperty('commissionCap');

    userEvent.clear(limit);
    userEvent.type(limit, '0');
    fireEvent.submit(limit.closest('form')); // past the browser's own number check
    expect(await screen.findByText('Enter a whole number from 1 to 100.')).toBeInTheDocument();
    expect(patches()).toHaveLength(1);

    userEvent.click(screen.getByRole('switch', { name: 'Auto-close commissions at a limit' }));
    expect(screen.queryByLabelText(AUTO_CLOSE_QUESTION)).not.toBeInTheDocument();
    userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1].body.commissionCap).toBeNull();
  });

  test('buyers see "Full right now" and cannot order while an artist is at their limit', async () => {
    signedIn();
    const other = '99999999-9999-4999-8999-999999999999';
    routes[`GET /api/artists/${other}`] = {
      status: 200,
      body: {
        ...PROFILE_DETAIL(), userId: other, username: 'reef', displayName: 'Reef',
        commissionCap: 2, openCommissionsCount: 2, openForCommissions: false,
        tiers: [{ id: '88888888-8888-4888-8888-888888888888', artistId: other, title: 'Bust', description: 'A bust.', mediumSummary: 'Digital', basePriceCents: 2500, estimatedTurnaroundDays: 7, updateIntervalDays: 3, maxRevisions: 1, isActive: true }],
      },
    };
    window.location.hash = `#/artist/${other}`;
    render(<App />);
    expect(await screen.findByText('Full right now')).toBeInTheDocument();
    expect(await screen.findByText(/reached their limit of open commissions/)).toBeInTheDocument();
  });
});

describe('threads and order people', () => {
  const ARTIST_PARTY = { id: ARTIST_ID, username: 'coral', displayName: 'Coral', hasArtistProfile: true };
  const ME = { id: USER.id, username: USER.username, displayName: USER.displayName, hasArtistProfile: false };
  const withParties = (o, parties = { client: ME, artist: ARTIST_PARTY }) => ({ ...o, parties });
  const update = (n, extra = {}) => ({
    id: `6666666${n}-6666-4666-8666-666666666666`, orderId: ORDER_ID, authorId: ARTIST_ID, updateType: 'WIP_PROGRESS',
    notes: `Progress ${n}`, previewAssetUrl: null, referenceImages: [], createdAt: `2026-11-2${n}T00:00:00.000Z`, ...extra,
  });

  test('signed-out visitors get no chat bubble', async () => {
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Sign up' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Threads' })).not.toBeInTheDocument();
  });

  test('signed in: the bubble sits before the theme toggle and marks the Threads page', async () => {
    signedIn();
    routes['GET /api/orders'] = { status: 200, body: { ...EMPTY_PAGE, items: [] } };
    render(<App />);
    const bubble = await screen.findByRole('link', { name: 'Threads' });
    expect(bubble).toHaveAttribute('href', '#/threads');
    const toggle = document.querySelector('.theme-toggle');
    expect(bubble.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    userEvent.click(bubble);
    window.location.hash = '#/threads';
    expect(await screen.findByRole('heading', { name: 'Threads', level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Threads' })).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByText(/No conversations yet/)).toBeInTheDocument();
  });

  test('order cards and Order details link the artist to their page; a commissioner without a shop is plain text', async () => {
    signedIn();
    serveOrder(() => withParties(order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true })));
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const drawer = await screen.findByRole('dialog', { name: /order details/i });
    const people = await within(drawer).findByText((_, el) => el?.classList?.contains('order-people') && /Artist: Coral/.test(el.textContent));
    expect(within(people).getByRole('link', { name: 'Coral' })).toHaveAttribute('href', `#/artist/${ARTIST_ID}`);
    expect(people).toHaveTextContent('Commissioner: You');

    const card = document.querySelector('.order-card');
    expect(within(card).getByRole('link', { name: 'Coral' })).toHaveAttribute('href', `#/artist/${ARTIST_ID}`);

  });

  test('Order details: a jump bar, posts collapse to the latest few, revisions keep their numbers', async () => {
    signedIn();
    const updates = [
      update(1, { updateType: 'SKETCH', notes: 'First sketch' }),
      update(2, { updateType: 'REVISION_NOTE', authorId: USER.id, notes: 'Bigger claws' }),
      update(3),
      update(4),
      update(5, { updateType: 'REVISION_NOTE', authorId: USER.id, notes: 'Warmer sea' }),
      update(6),
    ];
    serveOrder(() => withParties(order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true, revisionsUsed: 2 })), updates);
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const jump = await screen.findByRole('navigation', { name: 'Order sections' });
    await waitFor(() => expect(within(jump).getByRole('button', { name: 'Posts & artwork (6)' })).toBeInTheDocument());
    expect(within(jump).getByRole('button', { name: 'Brief & payments' })).toBeInTheDocument();

    expect(screen.queryByText('First sketch')).not.toBeInTheDocument();
    expect(screen.getByText('Warmer sea')).toBeInTheDocument();
    expect(screen.getByText('Revision note 2 of 3')).toBeInTheDocument(); // numbered over every post
    userEvent.click(screen.getByRole('button', { name: 'Show 2 earlier posts' }));
    expect(screen.getByText('First sketch')).toBeInTheDocument();
    expect(screen.getByText('Revision note 1 of 3')).toBeInTheDocument();

    const scrolled = [];
    window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.id); };
    try {
      userEvent.click(within(jump).getByRole('button', { name: 'Posts & artwork (6)' }));
      expect(scrolled).toEqual(['order-posts']);
    } finally {
      delete window.HTMLElement.prototype.scrollIntoView;
    }
    expect(screen.getByRole('button', { name: 'Open in Threads' })).toBeInTheDocument();
  });

  test('Threads: the list on one side; media stays tucked away until asked for, and revision notes send from the side', async () => {
    signedIn();
    const PIC = 'https://img.example.com/wip.png';
    let updates = [
      update(1, { updateType: 'SKETCH', notes: 'Here is the pose', previewAssetUrl: PIC }),
      update(2, { updateType: 'REVISION_NOTE', authorId: USER.id, notes: 'Love it, bigger claws?', referenceImages: ['https://img.example.com/ref.png'] }),
    ];
    serveOrder(() => withParties(order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true, revisionsUsed: 1 })), updates);
    routes[`GET /api/orders/${ORDER_ID}/updates`] = () => ({ status: 200, body: { orderId: ORDER_ID, items: updates, pagination: { ...EMPTY_PAGE.pagination, totalItems: updates.length, totalPages: 1 } } });
    routes[`POST /api/orders/${ORDER_ID}/updates`] = () => {
      updates = [...updates, update(3, { updateType: 'REVISION_NOTE', authorId: USER.id, notes: calls.at(-1).body.notes })];
      return { status: 201, body: updates.at(-1) };
    };
    window.location.hash = '#/threads';
    render(<App />);

    const list = await screen.findByRole('navigation', { name: 'Conversations' });
    const item = await within(list).findByRole('link', { name: /Coral/ });
    expect(item).toHaveTextContent('Artist');
    expect(item).toHaveTextContent('A cozy crab drinking tea by the sea.');
    expect(screen.getByText('Pick a conversation')).toBeInTheDocument();

    userEvent.click(item);
    window.location.hash = `#/threads/${ORDER_ID}`;
    const thread = await screen.findByRole('article', { name: 'Coral' });
    expect(within(list).getByRole('link', { name: /Coral/ })).toHaveAttribute('aria-current', 'page');
    const head = within(thread).getByRole('heading', { name: 'Coral' });
    expect(within(head).getByRole('link', { name: 'Coral' })).toHaveAttribute('href', `#/artist/${ARTIST_ID}`);

    const messages = await within(thread).findByRole('list', { name: 'Messages' });
    // The artist's posts name them with a link to their page too.
    expect(within(messages).getAllByRole('link', { name: 'Coral' }).every((a) => a.getAttribute('href') === `#/artist/${ARTIST_ID}`)).toBe(true);
    expect(within(messages).getByText('A cozy crab drinking tea by the sea.')).toBeInTheDocument(); // the brief opens it
    expect(within(messages).getByText('Here is the pose')).toBeInTheDocument();
    expect(within(messages).getByText(/Revision note 1 of 3/)).toBeInTheDocument();
    expect(within(messages).queryByRole('img')).not.toBeInTheDocument(); // pictures live in Artwork

    // No artwork column: pictures open from the Media toggle.
    expect(within(thread).queryByRole('region', { name: 'Artwork' })).not.toBeInTheDocument();
    expect(within(thread).queryByRole('complementary', { name: 'Media' })).not.toBeInTheDocument();
    const toggle = within(thread).getByRole('button', { name: /^Media/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    userEvent.click(toggle);
    let media = within(thread).getByRole('complementary', { name: 'Media' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(media).getByRole('tab', { name: /Watermarked/ })).toHaveAttribute('aria-selected', 'true');
    expect(within(media).getByRole('img', { name: 'Sketch' })).toBeInTheDocument();
    userEvent.click(within(media).getByRole('tab', { name: 'Full artwork' }));
    expect(within(media).getByText(/once the artist delivers it/)).toBeInTheDocument();
    userEvent.keyboard('{Escape}');
    expect(within(thread).queryByRole('complementary', { name: 'Media' })).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();

    // "See the picture in Artwork" opens Media right at that picture; it zooms on click.
    const links = within(messages).getAllByRole('button', { name: 'See the picture in Artwork' });
    expect(links).toHaveLength(2);
    userEvent.click(links[1]);
    media = within(thread).getByRole('complementary', { name: 'Media' });
    expect(within(media).getByRole('tab', { name: /References/ })).toHaveAttribute('aria-selected', 'true');
    const zoom = within(media).getByRole('button', { name: 'View Reference 1 full size' });
    expect(zoom.closest('li')).toHaveClass('is-target');
    expect(zoom).toHaveFocus();
    userEvent.click(links[0]);
    expect(within(media).getByRole('tab', { name: /Watermarked/ })).toHaveAttribute('aria-selected', 'true');
    expect(within(media).getByRole('button', { name: 'View Sketch full size' }).closest('li')).toHaveClass('is-target');
    userEvent.click(within(media).getByRole('button', { name: 'Close media' }));

    // Contract status sits in one compact bar.
    const contract = within(thread).getByRole('region', { name: 'Contract' });
    expect(contract).toHaveTextContent('Revisions1 / 3');

    userEvent.type(within(thread).getByLabelText('What would you like changed?'), 'Maybe a teacup too');
    userEvent.click(within(thread).getByRole('button', { name: 'Send note (uses 1 of 2 left)' }));
    expect(await screen.findByText('Your note was sent to the artist.')).toBeInTheDocument();
    expect(await within(messages).findByText('Maybe a teacup too')).toBeInTheDocument();
    const sent = calls.find((c) => c.method === 'POST' && c.pathname.endsWith('/updates'));
    expect(sent.body).toEqual({ updateType: 'REVISION_NOTE', notes: 'Maybe a teacup too' });

    // Order details opens on top of the thread; closing it stays in Threads.
    userEvent.click(within(thread).getByRole('button', { name: 'Order details' }));
    const drawer = await screen.findByRole('dialog');
    await within(drawer).findByText('The brief');
    expect(within(drawer).queryByRole('button', { name: 'Open in Threads' })).not.toBeInTheDocument();
    expect(window.location.hash).toBe(`#/threads/${ORDER_ID}`);
    userEvent.click(within(drawer).getByRole('button', { name: 'Close details' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(window.location.hash).toBe(`#/threads/${ORDER_ID}`);
    expect(screen.getByRole('article', { name: 'Coral' })).toBe(thread);
  });

  test('Threads: switching conversations reuses the same workspace instead of rebuilding it', async () => {
    signedIn();
    const OTHER_ID = '88888888-8888-4888-8888-888888888888';
    const REEF = { id: '99999999-9999-4999-8999-999999999999', username: 'reef', displayName: 'Reef', hasArtistProfile: true };
    const first = withParties(order({ status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true, updatedAt: '2026-11-25T00:00:00.000Z' }));
    const second = withParties(
      order({ id: OTHER_ID, artistId: REEF.id, briefSummary: 'A lighthouse at dusk.', status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }),
      { client: ME, artist: REEF },
    );
    serveOrder(() => first, [update(1, { notes: 'First thread post' })]);
    routes['GET /api/orders'] = { status: 200, body: { ...EMPTY_PAGE, items: [first, second] } };
    routes[`GET /api/orders/${OTHER_ID}`] = { status: 200, body: second };
    routes[`GET /api/orders/${OTHER_ID}/updates`] = {
      status: 200,
      body: { orderId: OTHER_ID, items: [update(2, { orderId: OTHER_ID, authorId: REEF.id, notes: 'Second thread post' })], pagination: { ...EMPTY_PAGE.pagination, totalItems: 1, totalPages: 1 } },
    };
    window.location.hash = `#/threads/${ORDER_ID}`;
    render(<App />);
    const thread = await screen.findByRole('article', { name: 'Coral' });
    const log = within(thread).getByRole('list', { name: 'Messages' });
    await within(log).findByText('First thread post');

    userEvent.click(within(screen.getByRole('navigation', { name: 'Conversations' })).getByRole('link', { name: /Reef/ }));
    window.location.hash = `#/threads/${OTHER_ID}`;
    expect(await within(log).findByText('Second thread post')).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Reef' })).toBe(thread); // same node: no remount, no jump
    expect(within(thread).getByRole('list', { name: 'Messages' })).toBe(log);
    expect(thread).not.toHaveAttribute('aria-busy');
  });

  test('Threads: the contract bar offers the payment that is due', async () => {
    signedIn();
    serveOrder(() => withParties(order({
      status: 'AWAITING_FINAL_PAYMENT', depositPaid: true, sketchApproved: true,
      deliverable: { id: 'd1', watermarkPreviewUrl: 'https://img.example.com/final-wm.png', finalAssetUrl: null, finalFile: null, unlocked: false, createdAt: '2026-11-26T00:00:00.000Z' },
    })));
    window.location.hash = `#/threads/${ORDER_ID}`;
    render(<App />);
    const thread = await screen.findByRole('article', { name: 'Coral' });
    const contract = within(thread).getByRole('region', { name: 'Contract' });
    expect(contract).toHaveTextContent('DepositPaid');
    expect(contract).toHaveTextContent('FinalNot paid');

    // The full artwork stays locked until paid; the watermarked preview is there.
    userEvent.click(within(thread).getByRole('button', { name: /^Media/ }));
    const media = within(thread).getByRole('complementary', { name: 'Media' });
    expect(within(media).getByRole('img', { name: 'Final piece (watermarked)' })).toBeInTheDocument();
    userEvent.click(within(media).getByRole('tab', { name: 'Full artwork' }));
    expect(within(media).getByText(/unlocks after you pay the final balance/)).toBeInTheDocument();

    userEvent.click(within(contract).getByRole('button', { name: /Pay final balance/ }));
    expect(await screen.findByRole('form', { name: 'Payment details' })).toBeInTheDocument();
  });

  test('Threads as the artist: the commissioner is named, and the artist posts updates there', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'BOTH' } } };
    const CLIENT = { id: '77777777-7777-4777-8777-777777777777', username: 'pearl', displayName: 'Pearl', hasArtistProfile: false };
    serveOrder(() => withParties(
      order({ clientId: CLIENT.id, artistId: USER.id, status: 'IN_PROGRESS', depositPaid: true, sketchApproved: true }),
      { client: CLIENT, artist: { ...ME, hasArtistProfile: true } },
    ));
    window.location.hash = `#/threads/${ORDER_ID}`;
    render(<App />);
    const thread = await screen.findByRole('article', { name: 'Pearl' });
    expect(within(thread).queryByRole('link', { name: 'Pearl' })).not.toBeInTheDocument(); // no shop to link to
    expect(within(thread).getByText(/Commissioner · Order #/)).toBeInTheDocument();
    expect(within(thread).getByText('Post Sketch / WIP Update')).toBeInTheDocument();
    expect(within(thread).queryByText('Send Revision / Feedback Note')).not.toBeInTheDocument();

    // Delivering the final piece happens in Order details, opened over the thread.
    userEvent.click(within(within(thread).getByRole('region', { name: 'Contract' })).getByRole('button', { name: 'Deliver final piece' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#/threads/${ORDER_ID}`);
  });
});

describe('disputed orders cannot be deleted', () => {
  test('only completed or cancelled orders are deletable (the API answers 409 for a disputed one)', () => {
    expect(DELETABLE_STATUSES).toEqual(['COMPLETED', 'CANCELLED']);
  });

  test('My Orders: a disputed order can be archived, but Delete is disabled and says why', async () => {
    signedIn();
    routes['GET /api/orders'] = { status: 200, body: { ...EMPTY_PAGE, items: [order({ status: 'DISPUTED', depositPaid: true, sketchApproved: true, archived: false })] } };
    window.location.hash = '#/orders';
    render(<App />);

    const del = await screen.findByRole('button', { name: 'Delete' });
    expect(del).toBeDisabled();
    expect(del).toHaveAccessibleDescription(DISPUTED_DELETE_NOTE);
    expect(screen.getByRole('button', { name: 'Archive' })).toBeEnabled();
    userEvent.click(del);
    expect(screen.queryByRole('group', { name: 'Confirm delete' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });
});

describe('Crab Court disputes queue', () => {
  const ADMIN = { ...USER, role: 'ADMIN' };
  const CLIENT_ID = '44444444-4444-4444-8444-444444444444';
  const DISPUTE_ID = '55555555-5555-4555-8555-555555555555';
  const queueItem = ({ method = 'CARD', status = 'OPEN' } = {}) => ({
    dispute: {
      id: DISPUTE_ID, orderId: ORDER_ID, openedByUserId: CLIENT_ID, reasonCode: 'QUALITY_MISMATCH',
      details: 'The colours are nothing like the brief.', resolutionStatus: status, resolutionNotes: null,
      resolvedByUserId: null, resolvedAt: null, createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
    },
    order: {
      id: ORDER_ID, status: 'DISPUTED', briefSummary: 'A crab knight', pieceTitle: 'Crab knight', agreedPriceCents: 10000,
      depositAmountCents: 5000, finalAmountCents: 5000, depositPaid: true, finalPaid: false, hasDeliverable: false,
      createdAt: '2026-11-10T00:00:00.000Z',
    },
    parties: {
      client: { id: CLIENT_ID, username: 'coral', displayName: 'Coral' },
      artist: { id: ARTIST_ID, username: 'pinch', displayName: 'Pinch' },
    },
    payments: [{ stage: 'DEPOSIT', method, amountCents: 5000, paidAt: '2026-11-11T00:00:00.000Z' }],
    refundPreview: {
      full: [{ stage: 'DEPOSIT', amountCents: 5000, destination: method }],
      partial: [{ stage: 'DEPOSIT', amountCents: 2500, destination: method }],
    },
  });
  const serveQueue = (items) => {
    routes['GET /api/admin/disputes'] = () => ({ status: 200, body: { items: items(), pagination: { page: 1, limit: 50, totalItems: items().length, totalPages: 1 } } });
  };
  const resolveCalls = () => calls.filter((c) => c.method === 'PATCH' && c.pathname === `/api/orders/${ORDER_ID}/dispute`);
  /** Cards start compact; this opens the (only) one and returns its decision form. */
  const openResolveForm = async () => {
    userEvent.click(await screen.findByRole('button', { name: 'Review dispute' }));
    return screen.findByRole('form', { name: 'Resolve dispute on order 22222222' });
  };

  test('non-admins get no Disputes link and only an explanation; the queue is never requested', async () => {
    signedIn();
    window.location.hash = '#/disputes';
    render(<App />);
    expect(await screen.findByText(/only crab court admins can review disputes/i)).toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: 'Primary navigation' })).queryByRole('link', { name: 'Disputes' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.pathname === '/api/admin/disputes')).toBe(false);
  });

  test('admins see the queue: parties, how it was paid, and what each refund would do', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: ADMIN } };
    serveQueue(() => [queueItem()]);
    window.location.hash = '#/disputes';
    render(<App />);

    expect(await within(screen.getByRole('navigation', { name: 'Primary navigation' })).findByRole('link', { name: 'Disputes' })).toBeInTheDocument();
    const card = await screen.findByRole('article', { name: 'Crab knight · Order #22222222' });
    expect(within(card).getByText('Opened by Coral (commissioner)', { exact: false })).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Pinch' })).toHaveAttribute('href', `#/artist/${ARTIST_ID}`);
    userEvent.click(within(card).getByRole('button', { name: 'Review dispute' }));
    const review = screen.getByRole('dialog', { name: 'Crab knight · Order #22222222' });
    expect(within(within(review).getByRole('region', { name: 'Payments' })).getByText(/paid by card/)).toBeInTheDocument();
    expect(within(review).getByRole('link', { name: 'Pinch' })).toHaveAttribute('href', `#/artist/${ARTIST_ID}`);
    expect(within(review).getByText(/\$50\.00 deposit back to the card that paid/)).toBeInTheDocument();
    expect(within(review).getByText(/\$25\.00 deposit back to the card that paid/)).toBeInTheDocument();
    expect(within(review).getByRole('radio', { name: /mark as under review/i })).toBeInTheDocument();
    userEvent.click(within(review).getByRole('button', { name: 'Close' }));

    const filters = screen.getByRole('group', { name: 'Filter disputes' });
    userEvent.click(within(filters).getByRole('button', { name: 'Under review' }));
    await waitFor(() => expect(calls.some((c) => c.pathname === '/api/admin/disputes' && new URLSearchParams(c.search).get('status') === 'UNDER_REVIEW')).toBe(true));
    expect(within(filters).getByRole('button', { name: 'Under review' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('a full refund of a card payment: notes required, sends only the decision, toasts "Refunded to card"', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: ADMIN } };
    let resolved = false;
    serveQueue(() => (resolved ? [] : [queueItem()]));
    routes[`PATCH /api/orders/${ORDER_ID}/dispute`] = () => {
      resolved = true;
      return {
        status: 200,
        body: {
          dispute: { ...queueItem().dispute, resolutionStatus: 'RESOLVED_REFUND' },
          order: order({ status: 'CANCELLED' }),
          refunds: [{ stage: 'DEPOSIT', amountCents: 5000, destination: 'CARD' }],
        },
      };
    };
    window.location.hash = '#/disputes';
    render(<App />);

    const form = await openResolveForm();
    const submit = within(form).getByRole('button', { name: 'Resolve dispute' });
    expect(submit).toBeDisabled();
    userEvent.click(within(form).getByRole('radio', { name: /refund the buyer in full/i }));
    expect(submit).toBeDisabled();
    userEvent.type(within(form).getByRole('textbox'), 'Too short');
    expect(within(form).getByText(/at least 10 characters/)).toBeInTheDocument();
    expect(submit).toBeDisabled();
    userEvent.type(within(form).getByRole('textbox'), ', the brief was not followed.');
    userEvent.click(submit);

    expect(await screen.findByText('Refunded to card: $50.00')).toBeInTheDocument();
    expect(resolveCalls().map((c) => c.body)).toEqual([{ resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: 'Too short, the brief was not followed.' }]);
    expect(await screen.findByText(/no disputes waiting/i)).toBeInTheDocument();
  });

  test('a split of an account-funds payment toasts "Refunded to CrabInk balance"; a failure stays on the card', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: ADMIN } };
    serveQueue(() => [queueItem({ method: 'ACCOUNT_FUNDS', status: 'UNDER_REVIEW' })]);
    let attempt = 0;
    routes[`PATCH /api/orders/${ORDER_ID}/dispute`] = () => {
      attempt += 1;
      if (attempt === 1) return { status: 409, body: { error: { code: 'INSUFFICIENT_FUNDS', message: 'The artist’s CrabInk balance no longer covers this refund.' } } };
      return {
        status: 200,
        body: {
          dispute: { ...queueItem().dispute, resolutionStatus: 'RESOLVED_PARTIAL_REFUND' },
          order: order({ status: 'CANCELLED' }),
          refunds: [{ stage: 'DEPOSIT', amountCents: 2500, destination: 'ACCOUNT_FUNDS' }],
        },
      };
    };
    window.location.hash = '#/disputes';
    render(<App />);

    const form = await openResolveForm();
    expect(within(form).queryByRole('radio', { name: /mark as under review/i })).not.toBeInTheDocument();
    expect(within(form).getByText(/\$25\.00 deposit back to the CrabInk balance/)).toBeInTheDocument();
    userEvent.click(within(form).getByRole('radio', { name: /split: refund half/i }));
    userEvent.type(within(form).getByRole('textbox'), 'Half the work was delivered.');
    userEvent.click(within(form).getByRole('button', { name: 'Resolve dispute' }));
    expect(await within(form).findByText(/no longer covers this refund/)).toBeInTheDocument();

    userEvent.click(within(form).getByRole('button', { name: 'Resolve dispute' }));
    expect(await screen.findByText('Refunded to CrabInk balance: $25.00')).toBeInTheDocument();
    expect(resolveCalls()).toHaveLength(2);
    expect(resolveCalls()[1].body.resolutionStatus).toBe('RESOLVED_PARTIAL_REFUND');
  });

  test('cards start compact; Review opens a pop-up that closes with ×, Close, Escape or the backdrop and keeps the draft', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: ADMIN } };
    serveQueue(() => [queueItem()]);
    window.location.hash = '#/disputes';
    render(<App />);
    const card = await screen.findByRole('article', { name: 'Crab knight · Order #22222222' });
    expect(within(card).getByText('Open')).toHaveClass('court-pill-open');
    expect(within(card).getByText('Coral')).toBeInTheDocument();
    expect(within(card).getByText('$100.00')).toBeInTheDocument();
    expect(within(card).getByText('The colours are nothing like the brief.', { selector: '.court-preview' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('form')).not.toBeInTheDocument();

    const name = 'Crab knight · Order #22222222';
    const reviewButton = within(card).getByRole('button', { name: 'Review dispute' });
    userEvent.click(reviewButton);
    let dialog = screen.getByRole('dialog', { name });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(within(dialog).getByRole('link', { name: 'Open the order thread' })).toHaveAttribute('href', `#/threads/${ORDER_ID}`);
    expect(within(dialog).getByText('The colours are nothing like the brief.', { selector: 'blockquote' })).toBeInTheDocument();
    const form = within(dialog).getByRole('form', { name: 'Resolve dispute on order 22222222' });
    userEvent.click(within(form).getByRole('radio', { name: /dismiss/i }));
    userEvent.type(within(form).getByRole('textbox'), 'Both sides agreed.');

    // ×: closed, focus back on the card's button; the draft is still there next time.
    userEvent.click(within(dialog).getByRole('button', { name: 'Close dispute review' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(reviewButton).toHaveFocus();
    userEvent.click(reviewButton);
    dialog = screen.getByRole('dialog', { name });
    expect(within(dialog).getByRole('radio', { name: /dismiss/i })).toBeChecked();
    expect(within(dialog).getByRole('textbox')).toHaveValue('Both sides agreed.');

    // Escape, the backdrop, and clicking the card body itself.
    userEvent.keyboard('{esc}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    userEvent.click(within(card).getByText('Price'));
    expect(screen.getByRole('dialog', { name })).toBeInTheDocument();
    fireEvent.mouseDown(document.querySelector('.court-modal-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    userEvent.click(reviewButton);
    userEvent.click(within(screen.getByRole('dialog', { name })).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(resolveCalls()).toHaveLength(0);
  });

  test('notes for both parties: a fixed box with a 2,500 limit that does not count spaces, a live counter and a shake', async () => {
    expect(NOTES_LIMIT).toBe(2500);
    expect(countNonSpace(' a b\n\tc ')).toBe(3);
    expect(fitNonSpace('ab', 'abcd', 3)).toEqual({ value: 'abc', clamped: true });
    expect(fitNonSpace('a  b', 'a  b c d', 3)).toEqual({ value: 'a  b c ', clamped: true }); // spaces are free
    expect(fitNonSpace('aXb', 'a123Xb', 4)).toEqual({ value: 'a1Xb', clamped: true }); // only the insertion is cut
    expect(fitNonSpace('abcd', 'abc', 3)).toEqual({ value: 'abc', clamped: false }); // shortening always works

    routes['GET /api/auth/me'] = { status: 200, body: { user: ADMIN } };
    serveQueue(() => [queueItem()]);
    window.location.hash = '#/disputes';
    render(<App />);
    const form = await openResolveForm();
    const notes = within(form).getByRole('textbox');
    expect(notes).toHaveClass('court-notes');
    expect(within(form).getByText('0 / 2,500')).toBeInTheDocument();

    const words = `${'crab '.repeat(624)}cr`; // 2,498 letters and 624 spaces
    fireEvent.change(notes, { target: { value: words } });
    expect(within(form).getByText('2,498 / 2,500')).toBeInTheDocument();
    expect(notes).not.toHaveAttribute('data-limit-shake');

    fireEvent.change(notes, { target: { value: `${words}abcd` } });
    expect(notes).toHaveValue(`${words}ab`);
    expect(within(form).getByText('2,500 / 2,500')).toBeInTheDocument();
    expect(notes).toHaveAttribute('data-limit-shake');
    expect(within(form).getByText('Limit of characters reached')).toBeInTheDocument();

    fireEvent.change(notes, { target: { value: `${words}a` } });
    expect(within(form).queryByText('Limit of characters reached')).not.toBeInTheDocument();
    expect(within(form).getByText('2,499 / 2,500')).toBeInTheDocument();
  });

  test('three layouts for scanning the queue; the choice is remembered', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: ADMIN } };
    serveQueue(() => [queueItem()]);
    window.location.hash = '#/disputes';
    const { unmount } = render(<App />);
    await screen.findByRole('article', { name: 'Crab knight · Order #22222222' });
    const layouts = screen.getByRole('group', { name: 'Layout' });
    expect(within(layouts).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Column', '2-column grid', '3-column grid']);
    expect(within(layouts).getByRole('button', { name: 'Column' })).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelector('.court-queue')).toHaveClass('court-list');

    userEvent.click(within(layouts).getByRole('button', { name: '3-column grid' }));
    expect(document.querySelector('.court-queue')).toHaveClass('court-grid-3');
    expect(within(layouts).getByRole('button', { name: '3-column grid' })).toHaveAttribute('aria-pressed', 'true');
    userEvent.click(within(layouts).getByRole('button', { name: '2-column grid' }));
    expect(document.querySelector('.court-queue')).toHaveClass('court-grid-2');

    unmount();
    render(<App />);
    await screen.findByRole('article', { name: 'Crab knight · Order #22222222' });
    expect(document.querySelector('.court-queue')).toHaveClass('court-grid-2');
  });

  test('marking under review needs no notes', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: ADMIN } };
    serveQueue(() => [queueItem()]);
    routes[`PATCH /api/orders/${ORDER_ID}/dispute`] = {
      status: 200,
      body: { dispute: { ...queueItem().dispute, resolutionStatus: 'UNDER_REVIEW' }, order: order({ status: 'DISPUTED' }), refunds: [] },
    };
    window.location.hash = '#/disputes';
    render(<App />);

    const form = await openResolveForm();
    userEvent.click(within(form).getByRole('radio', { name: /mark as under review/i }));
    userEvent.click(within(form).getByRole('button', { name: 'Mark under review' }));
    expect(await screen.findByText('Marked as under review')).toBeInTheDocument();
    expect(resolveCalls().map((c) => c.body)).toEqual([{ resolutionStatus: 'UNDER_REVIEW' }]);
  });
});

describe('refund wording', () => {
  const refundTx = (overrides) => ({ kind: 'REFUND', stage: 'DEPOSIT', pieceTitle: 'Crab knight', counterpartyName: 'Coral', ...overrides });

  test('ledger entries say where a refund went', () => {
    expect(describeTransaction(refundTx({ method: 'CARD' })).title).toBe('Deposit refunded to your card');
    expect(describeTransaction(refundTx({ method: 'CARD' })).detail).toMatch(/not added to your balance/);
    expect(describeTransaction(refundTx({ method: 'ACCOUNT_FUNDS', stage: 'FINAL' })).title).toBe('Final balance refunded to your CrabInk balance');
    expect(describeTransaction(refundTx({ method: null }))).toEqual({
      title: 'Deposit refunded to the commissioner',
      detail: '“Crab knight” · to Coral · Crab Court decision',
    });
  });

  test('refund lines name the amount, the stage and the destination', () => {
    expect(refundLines([
      { stage: 'DEPOSIT', amountCents: 5000, destination: 'CARD' },
      { stage: 'FINAL', amountCents: 1250, destination: 'ACCOUNT_FUNDS' },
    ])).toEqual(['$50.00 deposit back to the card that paid', '$12.50 final payment back to the CrabInk balance']);
    expect(refundLines([])).toEqual([]);
  });
});

describe('API base URL', () => {
  test('defaults to the local API and accepts a bare http(s) origin', () => {
    expect(resolveApiBaseUrl(undefined)).toBe('http://localhost:3000');
    expect(resolveApiBaseUrl('  ')).toBe('http://localhost:3000');
    expect(resolveApiBaseUrl('https://api.crabink.example')).toBe('https://api.crabink.example');
    expect(resolveApiBaseUrl('https://api.crabink.example//')).toBe('https://api.crabink.example');
    expect(resolveApiBaseUrl('http://localhost:4000')).toBe('http://localhost:4000');
  });

  test('anything but a bare origin falls back, with a warning', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const bad of ['https://api.crabink.example/v1', 'ftp://api.crabink.example', SCRIPT_URL, 'not a url', 'https://user:pw@api.crabink.example']) {
        expect(resolveApiBaseUrl(bad)).toBe('http://localhost:3000');
      }
      expect(warn).toHaveBeenCalledTimes(5);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('sign in and sign up polish', () => {
  test('the password has a show/hide eye and the fields show example placeholders', async () => {
    window.location.hash = '#/signup';
    render(<App />);
    const password = await screen.findByLabelText('Password');
    expect(password).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText('Email')).toHaveAttribute('placeholder', 'you@example.com');
    expect(screen.getByLabelText('Display name')).toHaveAttribute('placeholder', 'Cozy Crab');
    expect(screen.getByLabelText('Username')).toHaveAttribute('placeholder', 'cozy_crab');

    const eye = screen.getByRole('button', { name: 'Show password' });
    expect(eye).toHaveAttribute('aria-pressed', 'false');
    userEvent.type(password, 'a cozy long password');
    userEvent.click(eye);
    expect(password).toHaveAttribute('type', 'text');
    expect(password).toHaveValue('a cozy long password');
    expect(eye).toHaveAttribute('aria-pressed', 'true');
    userEvent.click(eye);
    expect(password).toHaveAttribute('type', 'password');

    userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('button', { name: 'Show password' })).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toHaveAttribute('placeholder', 'you@example.com');
    expect(screen.queryByText(/forgot/i)).not.toBeInTheDocument(); // no email recovery without an email service
  });
});

describe('change password', () => {
  const OLD = 'a cozy long password';
  const NEW = 'tea by the sea, every day';
  const fill = (current, next, confirm = next) => {
    userEvent.type(screen.getByLabelText('Current password'), current);
    userEvent.type(screen.getByLabelText('New password'), next);
    userEvent.type(screen.getByLabelText('Confirm new password'), confirm);
  };
  const openCard = async () => {
    signedIn();
    window.location.hash = '#/settings';
    render(<App />);
    return screen.findByRole('form', { name: 'Change password' });
  };
  const sent = () => calls.filter((c) => c.pathname === '/api/auth/password');

  test('passwordChangeProblems mirrors the API: 12+ characters, at most 72 bytes, different, confirmed', () => {
    expect(passwordChangeProblems({ current: OLD, next: NEW, confirm: NEW })).toEqual({});
    expect(passwordChangeProblems({ current: '', next: NEW, confirm: NEW }).current).toMatch(/password you sign in with/);
    expect(passwordChangeProblems({ current: OLD, next: 'short', confirm: 'short' }).next).toMatch(/at least 12/);
    expect(passwordChangeProblems({ current: OLD, next: 'a'.repeat(72), confirm: 'a'.repeat(72) })).toEqual({});
    expect(passwordChangeProblems({ current: OLD, next: 'a'.repeat(73), confirm: 'a'.repeat(73) }).next).toMatch(/73 of 72 bytes/);
    expect(passwordChangeProblems({ current: OLD, next: 'é'.repeat(37), confirm: 'é'.repeat(37) }).next).toMatch(/74 of 72 bytes/);
    expect(passwordChangeProblems({ current: OLD, next: OLD, confirm: OLD }).next).toMatch(/different/);
    expect(passwordChangeProblems({ current: OLD, next: NEW, confirm: 'tea by the sea' }).confirm).toMatch(/doesn’t match/);
  });

  test('lives in Account info with eye toggles; problems are shown before anything is sent', async () => {
    const card = await openCard();
    expect(within(card).getByRole('heading', { name: 'Change password' })).toBeInTheDocument();
    for (const name of ['Show current password', 'Show new password', 'Show confirmed password']) {
      expect(within(card).getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
    }
    userEvent.click(within(card).getByRole('button', { name: 'Show new password' }));
    expect(screen.getByLabelText('New password')).toHaveAttribute('type', 'text');
    expect(screen.getByLabelText('Current password')).toHaveAttribute('type', 'password');

    fill(OLD, NEW, 'not the same at all');
    userEvent.click(within(card).getByRole('button', { name: 'Change password' }));
    expect(await within(card).findByText('This doesn’t match the new password.')).toBeInTheDocument();
    expect(screen.getByLabelText('Confirm new password')).toHaveAttribute('aria-invalid', 'true');
    expect(sent()).toHaveLength(0);
  });

  test('a wrong current password is pointed out in place (no sign-out); the right one changes it and clears the form', async () => {
    let attempt = 0;
    routes['PATCH /api/auth/password'] = () => {
      attempt += 1;
      return attempt === 1
        ? { status: 401, body: { error: { code: 'INVALID_CURRENT_PASSWORD', message: 'Your current password is not correct.' } } }
        : { status: 204 };
    };
    const card = await openCard();
    fill('not my password!', NEW);
    userEvent.click(within(card).getByRole('button', { name: 'Change password' }));
    expect(await within(card).findByText('That isn’t your current password.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Current password')).toHaveFocus());
    expect(screen.getByRole('button', { name: /account menu/i })).toBeInTheDocument(); // still signed in

    userEvent.clear(screen.getByLabelText('Current password'));
    userEvent.type(screen.getByLabelText('Current password'), OLD);
    userEvent.click(within(card).getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('Password changed')).toBeInTheDocument();
    expect(sent().map((c) => [c.method, c.body])).toEqual([
      ['PATCH', { currentPassword: 'not my password!', newPassword: NEW }],
      ['PATCH', { currentPassword: OLD, newPassword: NEW }],
    ]);
    for (const label of ['Current password', 'New password', 'Confirm new password']) expect(screen.getByLabelText(label)).toHaveValue('');
  });
});

describe('names link to public pages', () => {
  test('portfolio pieces credit the artist with a link to their page', () => {
    render(
      <LightboxProvider>
        <PortfolioPiece
          sample={{ title: 'Tea crab', medium: 'Gouache', imageUrl: 'https://img.example.com/tea.png' }}
          byline="by Coral"
          artist={{ name: 'Coral', href: `#/artist/${ARTIST_ID}` }}
        />
      </LightboxProvider>,
    );
    expect(screen.getByRole('link', { name: 'Coral' })).toHaveAttribute('href', `#/artist/${ARTIST_ID}`);
  });

  test('the brief in Order details links the artist', async () => {
    signedIn();
    const parties = {
      client: { id: USER.id, username: USER.username, displayName: USER.displayName, hasArtistProfile: false },
      artist: { id: ARTIST_ID, username: 'coral', displayName: 'Coral', hasArtistProfile: true },
    };
    serveOrder(() => order({ parties }));
    window.location.hash = `#/orders/${ORDER_ID}`;
    render(<App />);
    const brief = (await screen.findByText('A cozy crab drinking tea by the sea.', { selector: '.brief-text' })).closest('section');
    expect(within(brief).getByRole('link', { name: 'Coral' })).toHaveAttribute('href', `#/artist/${ARTIST_ID}`);
  });
});

describe('menu and popover motion', () => {
  const mockMotion = (reduce) => {
    window.matchMedia = (query) => ({
      matches: reduce && query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    });
  };
  afterEach(() => { delete window.matchMedia; });

  test('the avatar menu fades out: inert and hidden from assistive tech at once, then removed', async () => {
    mockMotion(false);
    signedIn();
    render(<App />);
    await openMenu();
    const dropdown = screen.getByRole('menu').parentElement;
    expect(dropdown).not.toHaveClass('is-closing');
    userEvent.keyboard('{esc}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument(); // gone for screen readers right away
    expect(dropdown).toHaveClass('is-closing');
    expect(dropdown).toHaveAttribute('aria-hidden', 'true');
    expect(dropdown).toHaveAttribute('inert');
    await waitFor(() => expect(dropdown).not.toBeInTheDocument());
  });

  test('with prefers-reduced-motion the menu closes at once', async () => {
    mockMotion(true);
    signedIn();
    render(<App />);
    await openMenu();
    const dropdown = screen.getByRole('menu').parentElement;
    userEvent.keyboard('{esc}');
    expect(dropdown).not.toBeInTheDocument();
  });

  test('reopening Filters while the last panel fades out starts from the applied filters', async () => {
    mockMotion(false);
    window.location.hash = '#/commissions';
    render(<App />);
    const filter = await screen.findByRole('button', { name: /^Filter/ });
    userEvent.click(filter);
    const first = screen.getByRole('dialog', { name: 'Filters' });
    userEvent.type(within(first).getByLabelText(/min/i), '25');
    userEvent.keyboard('{esc}');
    expect(screen.queryByRole('dialog', { name: 'Filters' })).not.toBeInTheDocument();
    userEvent.click(filter);
    const second = screen.getByRole('dialog', { name: 'Filters' });
    expect(second).not.toBe(first);
    expect(within(second).getByLabelText(/min/i)).toHaveValue('');
  });
});

describe('notifications: bell, badges and the Crab pop-up', () => {
  const COMMISSIONER = { id: '77777777-7777-4777-8777-777777777777', username: 'coral', displayName: 'Coral', hasArtistProfile: false };
  const popup = () => screen.findByRole('status', { name: 'New notification' });
  let saved;
  beforeEach(() => {
    saved = { ...notificationConfig };
    notificationConfig.enabled = true;
    notificationConfig.intervalMs = 40;
  });
  afterEach(() => Object.assign(notificationConfig, saved));

  test('off by default under test, so other tests never see background requests', () => {
    expect(saved.enabled).toBe(false);
  });

  test('a new commission request: the first check is only a baseline, then the crab pops up and opens the order', async () => {
    signedIn();
    let orders = [];
    routes['GET /api/orders'] = () => ({ status: 200, body: { ...EMPTY_PAGE, items: orders } });
    render(<App />);
    const bell = await screen.findByRole('button', { name: 'Notifications' });
    await waitFor(() => expect(calls.filter((c) => c.pathname === '/api/orders').length).toBeGreaterThan(1));
    expect(screen.queryByRole('status', { name: 'New notification' })).not.toBeInTheDocument();

    orders = [order({ clientId: COMMISSIONER.id, artistId: USER.id, parties: { client: COMMISSIONER, artist: { id: USER.id, username: 'sandy', displayName: 'Sandy', hasArtistProfile: true } } })];
    const crab = await popup();
    expect(within(crab).getByText('You have a new commission!')).toBeInTheDocument();
    expect(within(crab).getByText('Coral sent you a request.')).toBeInTheDocument();
    expect(bell).toHaveAccessibleName('Notifications, 1 unread');
    expect(bell).toHaveTextContent('1');

    userEvent.click(bell);
    const panel = screen.getByRole('dialog', { name: 'Notifications' });
    expect(within(panel).getByRole('link', { name: /You have a new commission!/ })).toHaveAttribute('href', `#/orders/${ORDER_ID}`);
    userEvent.click(bell);

    userEvent.click(within(crab).getByRole('button', { name: 'Open' }));
    expect(window.location.hash).toBe(`#/orders/${ORDER_ID}`);
    await waitFor(() => expect(screen.queryByRole('status', { name: 'New notification' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Notifications' })).not.toHaveTextContent('1');
  });

  test('an artist update shows on Threads too; with Crab pop-ups off only the badges remain', async () => {
    signedIn();
    let current = order({ status: 'SKETCH_REVIEW', depositPaid: true });
    serveOrder(() => current, []);
    render(<App />);
    await screen.findByRole('button', { name: 'Notifications' });
    await waitFor(() => expect(calls.filter((c) => c.pathname === '/api/orders').length).toBeGreaterThan(1));

    routes[`GET /api/orders/${ORDER_ID}/updates`] = { status: 200, body: { orderId: ORDER_ID, items: [SKETCH_UPDATE], pagination: { ...EMPTY_PAGE.pagination, totalItems: 1, totalPages: 1 } } };
    current = order({ status: 'SKETCH_REVIEW', depositPaid: true, updatedAt: SKETCH_UPDATE.createdAt });
    const crab = await popup();
    expect(within(crab).getByText('Artist posted a sketch update!')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Threads, new messages' })).toHaveTextContent('!');

    userEvent.click(screen.getByRole('button', { name: /^Notifications/ }));
    userEvent.click(screen.getByRole('switch', { name: /Crab pop-up alerts/ }));
    expect(screen.queryByRole('status', { name: 'New notification' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toHaveTextContent('!');
    expect(window.localStorage.getItem(`crabink:crab-alerts:${USER.id}`)).toBe('false');
  });

  test('admins only hear about newly opened disputes, never order chatter', async () => {
    routes['GET /api/auth/me'] = { status: 200, body: { user: { ...USER, role: 'ADMIN' } } };
    routes['GET /api/admin/disputes'] = {
      status: 200,
      body: {
        ...EMPTY_PAGE,
        items: [{
          dispute: { id: '88888888-8888-4888-8888-888888888888', orderId: ORDER_ID, openedByUserId: USER.id, reasonCode: 'UNRESPONSIVE_PARTY', details: 'No updates for weeks.', resolutionStatus: 'OPEN', createdAt: '2026-12-01T00:00:00.000Z' },
          order: order({ status: 'DISPUTED' }),
          parties: { client: { id: USER.id, username: 'sandy', displayName: 'Sandy' }, artist: { id: ARTIST_ID, username: 'pinch', displayName: 'Pinch' } },
          payments: [],
        }],
      },
    };
    render(<App />);
    const crab = await popup();
    expect(within(crab).getByText(ADMIN_DISPUTE_TITLE)).toBeInTheDocument();
    userEvent.click(within(crab).getByRole('button', { name: 'Open' }));
    expect(window.location.hash).toBe('#/disputes');
    const polls = calls.filter((c) => c.pathname === '/api/admin/disputes');
    expect(polls[0].search).toContain('status=OPEN');
    expect(calls.some((c) => c.pathname.startsWith('/api/orders'))).toBe(false);
  });

  test('Settings has a Notifications section with the same switch', async () => {
    signedIn();
    window.location.hash = '#/settings?section=notifications';
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Notifications', level: 2 })).toBeInTheDocument();
    const toggle = screen.getByRole('switch', { name: /Crab pop-up alerts/ });
    expect(toggle).toBeChecked();
    userEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(screen.getByText(/only the badges/)).toBeInTheDocument();
  });
});

describe('settings: drafts and the unsaved-changes guard', () => {
  const DISCARD = 'Uncommitted changes, discard all?';
  const openSettings = async () => {
    signedIn();
    window.location.hash = '#/settings';
    render(<App />);
    return screen.findByRole('button', { name: 'Honey crab' });
  };
  const nav = () => screen.getByRole('navigation', { name: 'Settings sections' });

  test('a crab picture is only a preview: the header and storage change on Save changes', async () => {
    const honey = await openSettings();
    userEvent.click(honey);
    expect(honey).toHaveAttribute('aria-pressed', 'true');
    expect(loadPrefs(USER.id).avatar).toBeNull();
    expect(screen.queryByText('Profile picture updated')).not.toBeInTheDocument();

    userEvent.click(screen.getAllByRole('button', { name: 'Save changes' })[0]);
    expect(await screen.findByText('Profile picture updated')).toBeInTheDocument();
    expect(loadPrefs(USER.id).avatar).toEqual({ kind: 'preset', value: 'honey' });
    // Saved: leaving no longer asks.
    userEvent.click(within(nav()).getByRole('link', { name: 'Notifications' }));
    expect(await screen.findByRole('heading', { name: 'Notifications', level: 2 })).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  test('leaving with unsaved edits asks first: Continue editing keeps everything, Yes, discard drops it', async () => {
    const honey = await openSettings();
    userEvent.click(honey);
    userEvent.type(screen.getByLabelText('Display name'), ' Shell');

    // Another page (header link): held, still on Settings with the drafts.
    userEvent.click(within(screen.getByRole('navigation', { name: 'Primary navigation' })).getByRole('link', { name: 'Home' }));
    let dialog = await screen.findByRole('alertdialog', { name: DISCARD });
    expect(within(dialog).getByRole('button', { name: 'Continue editing' })).toHaveFocus();
    userEvent.click(within(dialog).getByRole('button', { name: 'Continue editing' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#/settings');
    expect(screen.getByRole('button', { name: 'Honey crab' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Display name')).toHaveValue('Sandy Shell');

    // Escape also means "keep editing".
    userEvent.click(within(nav()).getByRole('link', { name: 'Funds' }));
    dialog = await screen.findByRole('alertdialog', { name: DISCARD });
    userEvent.keyboard('{esc}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#/settings');

    // Switching sections and discarding: the edits are gone, nothing was saved.
    userEvent.click(within(nav()).getByRole('link', { name: 'Funds' }));
    dialog = await screen.findByRole('alertdialog', { name: DISCARD });
    userEvent.click(within(dialog).getByRole('button', { name: 'Yes, discard' }));
    await waitFor(() => expect(window.location.hash).toBe('#/settings?section=funds'));
    userEvent.click(within(nav()).getByRole('link', { name: 'Account info' }));
    expect(await screen.findByRole('button', { name: 'Honey crab' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByLabelText('Display name')).toHaveValue('Sandy');
    expect(loadPrefs(USER.id).avatar).toBeNull();
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });

  test('a half-typed password change counts as unsaved; an untouched page leaves freely', async () => {
    await openSettings();
    userEvent.click(within(nav()).getByRole('link', { name: 'Notifications' }));
    expect(await screen.findByRole('heading', { name: 'Notifications', level: 2 })).toBeInTheDocument();
    userEvent.click(within(nav()).getByRole('link', { name: 'Account info' }));

    userEvent.type(await screen.findByLabelText('Current password'), 'secret');
    window.location.hash = '#/orders'; // e.g. the avatar menu or the Back button
    const dialog = await screen.findByRole('alertdialog', { name: DISCARD });
    expect(window.location.hash).toBe('#/settings');
    userEvent.click(within(dialog).getByRole('button', { name: 'Yes, discard' }));
    expect(await screen.findByRole('heading', { name: 'My Orders' })).toBeInTheDocument();
  });
});

describe('back to top', () => {
  const realScrollTo = window.scrollTo;
  const realMatchMedia = window.matchMedia;
  let scrollTo;

  function setScroll(y) {
    Object.defineProperty(window, 'scrollY', { configurable: true, value: y });
    act(() => {
      window.dispatchEvent(new Event('scroll'));
    });
  }
  function motion(reduce) {
    window.matchMedia = (q) => ({ matches: reduce && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} });
  }

  beforeEach(() => {
    scrollTo = jest.fn();
    window.scrollTo = scrollTo;
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
  });
  afterEach(() => {
    window.scrollTo = realScrollTo;
    window.matchMedia = realMatchMedia;
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
  });

  test('stays hidden and out of the tab order near the top, then fades in past the threshold', async () => {
    render(<BackToTop />);
    const button = screen.getByTitle('Back to top');
    expect(button).toHaveAttribute('aria-hidden', 'true');
    expect(button).toHaveAttribute('tabindex', '-1');
    expect(button).not.toHaveClass('is-shown');

    setScroll(BACK_TO_TOP_AFTER + 200);
    await waitFor(() => expect(button).toHaveClass('is-shown'));
    expect(button).not.toHaveAttribute('aria-hidden');
    expect(button).not.toHaveAttribute('tabindex');
    expect(screen.getByRole('button', { name: 'Back to top' })).toBe(button);

    setScroll(10);
    await waitFor(() => expect(button).not.toHaveClass('is-shown'));
  });

  test('scrolls smoothly when motion is allowed', async () => {
    motion(false);
    render(<BackToTop />);
    setScroll(2000);
    const button = await screen.findByRole('button', { name: 'Back to top' });
    userEvent.click(button);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, left: 0, behavior: 'smooth' });
  });

  test('jumps instantly under prefers-reduced-motion: reduce', async () => {
    motion(true);
    render(<BackToTop />);
    setScroll(2000);
    userEvent.click(await screen.findByRole('button', { name: 'Back to top' }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, left: 0, behavior: 'auto' });
  });
});
