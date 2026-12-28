/**
 * Enhanced API utility with cookie-based JWT auth and automatic token refresh
 */

// Base URL that includes the /api/vN prefix (e.g. https://host/api/v1)
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL;
// Host-level URL derived from API_BASE_URL by stripping /api/... — no separate env var needed
export const API_URL = API_BASE_URL.replace(/\/api\/.*$/, '');

class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
    this.error = data?.error;
    this.name = 'ApiError';
  }
}

let refreshPromise = null;

async function attemptTokenRefresh() {
  if (!refreshPromise) {
    refreshPromise = fetch(`${API_BASE_URL}/developer/refresh-token`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    })
      .then((res) => res.ok)
      .catch(() => false)
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
}

const SKIP_REFRESH_ENDPOINTS = new Set([
  '/developer/login',
  '/developer/register',
  '/developer/logout',
  '/developer/refresh-token',
]);

const getHeaders = (customHeaders = {}) => ({
  'Content-Type': 'application/json',
  ...customHeaders,
});

const requestWithRefresh = async (endpoint, fetchInit, options = {}) => {
  const response = await fetch(`${API_BASE_URL}${endpoint}`, fetchInit);
  const contentType = response.headers.get('content-type');
  const isJson = contentType && contentType.includes('application/json');
  const data = isJson ? await response.json() : await response.text();

  if (response.ok) {
    return data;
  }

  const isAuthExpired =
    (response.status === 401 && data?.error !== 'EMAIL_NOT_VERIFIED') ||
    (response.status === 403 && data?.error === 'INVALID_TOKEN');

  if (isAuthExpired && !options._retried && !SKIP_REFRESH_ENDPOINTS.has(endpoint)) {
    const refreshed = await attemptTokenRefresh();
    if (refreshed) {
      return requestWithRefresh(endpoint, fetchInit, { ...options, _retried: true });
    }
  }

  if (response.status === 401 && data?.error !== 'EMAIL_NOT_VERIFIED') {
    const shouldRedirect = options.redirectOn401 !== false;
    if (shouldRedirect && window.location.pathname !== '/login') {
      window.location.href = '/login';
    }
  }

  if (response.status === 429) {
    const retrySec = Number(data?.retryAfter || response.headers.get('Retry-After') || 0);
    const waitText =
      retrySec >= 60
        ? ` Please try again in ${Math.ceil(retrySec / 60)} minute(s).`
        : retrySec > 0
          ? ` Please try again in ${retrySec} second(s).`
          : ' Please try again later.';
    const baseMsg = data?.message || 'Rate limit reached — too many requests.';
    throw new ApiError(
      baseMsg.toLowerCase().includes('try again') ? baseMsg : `${baseMsg}${waitText}`,
      429,
      data
    );
  }

  throw new ApiError(
    data?.message || data?.error || 'Request failed',
    response.status,
    data
  );
};

export const api = {
  get: async (endpoint, options = {}) =>
    requestWithRefresh(
      endpoint,
      {
        method: 'GET',
        credentials: 'include',
        headers: getHeaders(options.headers),
        ...options,
      },
      options
    ),

  post: async (endpoint, body, options = {}) =>
    requestWithRefresh(
      endpoint,
      {
        method: 'POST',
        credentials: 'include',
        headers: getHeaders(options.headers),
        body: JSON.stringify(body),
        ...options,
      },
      options
    ),

  put: async (endpoint, body, options = {}) =>
    requestWithRefresh(
      endpoint,
      {
        method: 'PUT',
        credentials: 'include',
        headers: getHeaders(options.headers),
        body: JSON.stringify(body),
        ...options,
      },
      options
    ),

  patch: async (endpoint, body, options = {}) =>
    requestWithRefresh(
      endpoint,
      {
        method: 'PATCH',
        credentials: 'include',
        headers: getHeaders(options.headers),
        body: JSON.stringify(body),
        ...options,
      },
      options
    ),

  delete: async (endpoint, options = {}) =>
    requestWithRefresh(
      endpoint,
      {
        method: 'DELETE',
        credentials: 'include',
        headers: getHeaders(options.headers),
        ...options,
      },
      options
    ),
};
