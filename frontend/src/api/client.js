const DEFAULT_API_BASE_URL = 'http://localhost:3000';

/**
 * The API origin, from REACT_APP_API_BASE_URL at build time (see .env.example),
 * falling back to the local dev API. Only a bare http(s) origin is accepted, so
 * a typo can't point session-cookie requests at a path or another scheme.
 */
export function resolveApiBaseUrl(raw = process.env.REACT_APP_API_BASE_URL) {
  const value = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!value) return DEFAULT_API_BASE_URL;
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value) return value;
  } catch {
    // fall through
  }
  // eslint-disable-next-line no-console
  console.warn(`Ignoring REACT_APP_API_BASE_URL="${raw}": it must be a bare origin like https://api.example.com.`);
  return DEFAULT_API_BASE_URL;
}

export const API_BASE_URL = resolveApiBaseUrl();

const STATUS_HINTS = {
  401: 'Unauthenticated: please sign in to continue.',
  403: 'Access denied: you do not have permission to perform this action.',
  404: 'Not found: the requested resource does not exist.',
  409: 'Conflict: this action is not valid for the current resource state.',
  422: 'Validation error: please check the highlighted fields.',
  429: 'Rate limit reached: please wait a moment before trying again.',
};

export class ApiError extends Error {
  constructor(status, code, message, details = [], requestId = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = Array.isArray(details) ? details : [];
    this.requestId = requestId;
    this.hint = STATUS_HINTS[status] || null;
  }
}

function buildUrl(path, params) {
  const url = new URL(`${API_BASE_URL}${path}`);
  if (params && typeof params === 'object') {
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    });
  }
  return url.toString();
}

// A request the server accepts but never answers (a paused or overloaded API)
// would otherwise leave screens waiting forever; after this long it fails instead.
export const REQUEST_TIMEOUT_MS = 20000;

export async function apiFetch(path, { method = 'GET', body, params, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const headers = {
    Accept: 'application/json',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  let rawText = '';
  try {
    response = await fetch(buildUrl(path, params), {
      method,
      credentials: 'include',
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(controller ? { signal: controller.signal } : {}),
    });
    // The timeout covers the body too: headers alone do not finish a request.
    if (response.status !== 204) rawText = await response.text();
  } catch (err) {
    if (controller?.signal.aborted) {
      throw new ApiError(
        0,
        'TIMEOUT',
        `The API at ${API_BASE_URL} did not answer in time. Make sure the server is running and not paused, then try again.`,
      );
    }
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      `Could not connect to the API at ${API_BASE_URL}. Make sure the server is running.`,
    );
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (response.status === 204) {
    return null;
  }

  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const errObj = data?.error ?? {};
    throw new ApiError(
      response.status,
      errObj.code || `HTTP_${response.status}`,
      errObj.message || STATUS_HINTS[response.status] || `HTTP Error ${response.status}`,
      errObj.details || [],
      errObj.requestId || null,
    );
  }

  return data;
}

/** Final files can be several MB, so their downloads get longer than JSON calls. */
export const FILE_TIMEOUT_MS = 60000;

/**
 * GET a binary file (cookie auth, same timeout rules as apiFetch). Resolves to a
 * Blob; error responses still carry the JSON error envelope and become ApiError.
 */
export async function apiFetchBlob(path, { params, timeoutMs = FILE_TIMEOUT_MS } = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  let blob = null;
  let errorText = '';
  try {
    response = await fetch(buildUrl(path, params), {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif,application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (response.ok) blob = await response.blob();
    else errorText = await response.text();
  } catch (err) {
    if (controller?.signal.aborted) {
      throw new ApiError(0, 'TIMEOUT', `The API at ${API_BASE_URL} did not finish sending the file in time. Please try again.`);
    }
    throw new ApiError(0, 'NETWORK_ERROR', `Could not connect to the API at ${API_BASE_URL}. Make sure the server is running.`);
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response.ok) {
    let errObj = {};
    try {
      errObj = JSON.parse(errorText)?.error ?? {};
    } catch {
      errObj = {};
    }
    throw new ApiError(
      response.status,
      errObj.code || `HTTP_${response.status}`,
      errObj.message || STATUS_HINTS[response.status] || `HTTP Error ${response.status}`,
      errObj.details || [],
      errObj.requestId || null,
    );
  }
  return blob;
}

// ---------------------------------------------------------------------------
// Auth (/api/auth/*)
// ---------------------------------------------------------------------------
export const authApi = {
  register: (payload) => apiFetch('/api/auth/register', { method: 'POST', body: payload }),
  login: (payload) => apiFetch('/api/auth/login', { method: 'POST', body: payload }),
  logout: () => apiFetch('/api/auth/logout', { method: 'POST' }),
  me: () => apiFetch('/api/auth/me'),
  // Only the display name can change; username and email are read-only.
  updateMe: (payload) => apiFetch('/api/auth/me', { method: 'PATCH', body: payload }),
  // { currentPassword, newPassword } → 204. A wrong current password is 401
  // INVALID_CURRENT_PASSWORD: the session stays valid, so it is not a sign-out.
  changePassword: (payload) => apiFetch('/api/auth/password', { method: 'PATCH', body: payload }),
};

// ---------------------------------------------------------------------------
// Artists (/api/artists/*)
// ---------------------------------------------------------------------------
export const artistsApi = {
  list: (params) => apiFetch('/api/artists', { params }),
  getById: (id) => apiFetch(`/api/artists/${id}`),
  createProfile: (payload) => apiFetch('/api/artists', { method: 'POST', body: payload }),
  updateProfile: (id, payload) => apiFetch(`/api/artists/${id}`, { method: 'PATCH', body: payload }),
  listTiers: (id, params) => apiFetch(`/api/artists/${id}/tiers`, { params }),
};

// ---------------------------------------------------------------------------
// Tiers (/api/tiers/*)
// ---------------------------------------------------------------------------
export const tiersApi = {
  list: (params) => apiFetch('/api/tiers', { params }),
  create: (payload) => apiFetch('/api/tiers', { method: 'POST', body: payload }),
  update: (id, payload) => apiFetch(`/api/tiers/${id}`, { method: 'PATCH', body: payload }),
};

// ---------------------------------------------------------------------------
// Saved payment methods (/api/payment-methods): metadata only, never a card number or CVV
// ---------------------------------------------------------------------------
export const paymentMethodsApi = {
  list: () => apiFetch('/api/payment-methods'),
  // { cardType, brand, last4, expMonth, expYear, cardholderName }
  save: (payload) => apiFetch('/api/payment-methods', { method: 'POST', body: payload }),
  remove: (id) => apiFetch(`/api/payment-methods/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

// ---------------------------------------------------------------------------
// Orders, Updates, Deliverables & Disputes (/api/orders/*)
// ---------------------------------------------------------------------------
export const ordersApi = {
  // params: { role, status, archived, page, limit }
  list: (params) => apiFetch('/api/orders', { params }),
  create: (payload) => apiFetch('/api/orders', { method: 'POST', body: payload }),
  // Archive / restore / delete affect only the signed-in user's own view of the order.
  archive: (id) => apiFetch(`/api/orders/${id}/archive`, { method: 'PUT' }),
  unarchive: (id) => apiFetch(`/api/orders/${id}/archive`, { method: 'DELETE' }),
  remove: (id) => apiFetch(`/api/orders/${id}`, { method: 'DELETE' }),
  getById: (id) => apiFetch(`/api/orders/${id}`),
  transition: (id, payload) => apiFetch(`/api/orders/${id}`, { method: 'PATCH', body: payload }),
  payDeposit: (id, payload) => apiFetch(`/api/orders/${id}/pay-deposit`, { method: 'POST', body: payload }),
  listUpdates: (id, params) => apiFetch(`/api/orders/${id}/updates`, { params }),
  createUpdate: (id, payload) => apiFetch(`/api/orders/${id}/updates`, { method: 'POST', body: payload }),
  getDeliverable: (id, params) => apiFetch(`/api/orders/${id}/deliverable`, { params }),
  // payload: { watermarkPreviewUrl, finalImage } (upload) or { watermarkPreviewUrl, finalAssetUrl } (link)
  submitDeliverable: (id, payload) => apiFetch(`/api/orders/${id}/deliverable`, { method: 'POST', body: payload, timeoutMs: FILE_TIMEOUT_MS }),
  // Uploaded final file, for the order's client or artist once it is paid in full. Resolves to a Blob.
  getDeliverableFile: (id, { download = false } = {}) =>
    apiFetchBlob(`/api/orders/${id}/deliverable/file`, { params: download ? { download: 'true' } : undefined }),
  payFinal: (id, payload) => apiFetch(`/api/orders/${id}/pay-final`, { method: 'POST', body: payload }),
  getDisputes: (id) => apiFetch(`/api/orders/${id}/dispute`),
  openDispute: (id, payload) => apiFetch(`/api/orders/${id}/dispute`, { method: 'POST', body: payload }),
  // ADMIN only: { resolutionStatus, resolutionNotes } → { dispute, order, refunds }
  resolveDispute: (id, payload) => apiFetch(`/api/orders/${id}/dispute`, { method: 'PATCH', body: payload }),
};

// ---------------------------------------------------------------------------
// Crab Court (ADMIN only)
// ---------------------------------------------------------------------------
export const adminApi = {
  // params: { status: 'OPEN' | 'UNDER_REVIEW', page, limit }
  listDisputes: (params) => apiFetch('/api/admin/disputes', { params }),
};

// ---------------------------------------------------------------------------
// Account funds (/api/wallet): balance, activity ledger and demo top-ups
// ---------------------------------------------------------------------------
export const walletApi = {
  get: () => apiFetch('/api/wallet'),
  // params: { kind: 'TOP_UP' | 'PAYMENT' | 'PAYOUT' | 'REFUND', page, limit }
  transactions: (params) => apiFetch('/api/wallet/transactions', { params }),
  // payload: { amountCents, paymentReference } plus exactly one of
  // savedPaymentMethodId or newCard ({ cardType, brand, last4, expMonth, expYear })
  topUp: (payload) => apiFetch('/api/wallet/top-ups', { method: 'POST', body: payload }),
};

export function formatCents(cents) {
  if (cents === null || cents === undefined) return '—';
  return `$${(Number(cents) / 100).toFixed(2)}`;
}
