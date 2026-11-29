export const API_BASE_URL = 'http://localhost:3000';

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

export async function apiFetch(path, { method = 'GET', body, params } = {}) {
  const headers = {
    Accept: 'application/json',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let response;
  try {
    response = await fetch(buildUrl(path, params), {
      method,
      credentials: 'include',
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      `Could not connect to the API at ${API_BASE_URL}. Make sure the server is running.`,
    );
  }

  if (response.status === 204) {
    return null;
  }

  const rawText = await response.text();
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

// ---------------------------------------------------------------------------
// Auth (/api/auth/*)
// ---------------------------------------------------------------------------
export const authApi = {
  register: (payload) => apiFetch('/api/auth/register', { method: 'POST', body: payload }),
  login: (payload) => apiFetch('/api/auth/login', { method: 'POST', body: payload }),
  logout: () => apiFetch('/api/auth/logout', { method: 'POST' }),
  me: () => apiFetch('/api/auth/me'),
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
// Orders, Updates, Deliverables & Disputes (/api/orders/*)
// ---------------------------------------------------------------------------
export const ordersApi = {
  list: (params) => apiFetch('/api/orders', { params }),
  create: (payload) => apiFetch('/api/orders', { method: 'POST', body: payload }),
  getById: (id) => apiFetch(`/api/orders/${id}`),
  transition: (id, payload) => apiFetch(`/api/orders/${id}`, { method: 'PATCH', body: payload }),
  payDeposit: (id, payload) => apiFetch(`/api/orders/${id}/pay-deposit`, { method: 'POST', body: payload }),
  listUpdates: (id, params) => apiFetch(`/api/orders/${id}/updates`, { params }),
  createUpdate: (id, payload) => apiFetch(`/api/orders/${id}/updates`, { method: 'POST', body: payload }),
  getDeliverable: (id, params) => apiFetch(`/api/orders/${id}/deliverable`, { params }),
  submitDeliverable: (id, payload) => apiFetch(`/api/orders/${id}/deliverable`, { method: 'POST', body: payload }),
  payFinal: (id, payload) => apiFetch(`/api/orders/${id}/pay-final`, { method: 'POST', body: payload }),
  getDisputes: (id) => apiFetch(`/api/orders/${id}/dispute`),
  openDispute: (id, payload) => apiFetch(`/api/orders/${id}/dispute`, { method: 'POST', body: payload }),
};

export function formatCents(cents) {
  if (cents === null || cents === undefined) return '—';
  return `$${(Number(cents) / 100).toFixed(2)}`;
}
