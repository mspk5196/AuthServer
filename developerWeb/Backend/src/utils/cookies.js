function parseExpiryToMs(str) {
  if (!str) return undefined;
  if (/^\d+$/.test(str)) return parseInt(str, 10) * 1000;
  const m = str.match(/^(\d+)([smhd])$/);
  if (!m) return undefined;
  const n = parseInt(m[1], 10);
  switch (m[2]) {
    case 's': return n * 1000;
    case 'm': return n * 60 * 1000;
    case 'h': return n * 60 * 60 * 1000;
    case 'd': return n * 24 * 60 * 60 * 1000;
    default: return undefined;
  }
}

function getBaseCookieOptions() {
  const cookieSecure = process.env.COOKIE_SECURE
    ? process.env.COOKIE_SECURE === 'true'
    : process.env.NODE_ENV === 'production';

  const opts = {
    httpOnly: true,
    secure: cookieSecure,
    sameSite: cookieSecure ? 'none' : 'lax',
    path: '/',
  };

  if (process.env.COOKIE_DOMAIN) {
    opts.domain = process.env.COOKIE_DOMAIN;
  }

  return opts;
}

function getRefreshExpiryDate() {
  const ms = parseExpiryToMs(process.env.JWT_REFRESH_EXPIRE || '7d') || 7 * 24 * 60 * 60 * 1000;
  return new Date(Date.now() + ms);
}

function setAuthCookies(res, accessToken, refreshToken, refreshMaxAgeOverrideMs = null) {
  const baseOpts = getBaseCookieOptions();
  const accessMaxAge = parseExpiryToMs(process.env.JWT_EXPIRE || '15m');
  const refreshMaxAge =
    typeof refreshMaxAgeOverrideMs === 'number' && refreshMaxAgeOverrideMs > 0
      ? refreshMaxAgeOverrideMs
      : parseExpiryToMs(process.env.JWT_REFRESH_EXPIRE || '7d');

  const accessOpts = { ...baseOpts };
  if (accessMaxAge) accessOpts.maxAge = accessMaxAge;

  const refreshOpts = { ...baseOpts };
  if (refreshMaxAge) refreshOpts.maxAge = refreshMaxAge;

  res.cookie('access_token', accessToken, accessOpts);
  res.cookie('refresh_token', refreshToken, refreshOpts);
}

function clearAuthCookies(res) {
  const baseOpts = getBaseCookieOptions();
  const cookieNames = [
    'access_token',
    'refresh_token',
    'cpanel_access_token',
    'cpanel_refresh_token',
  ];

  const domainsToClear = new Set([undefined]);
  if (process.env.COOKIE_DOMAIN) {
    domainsToClear.add(process.env.COOKIE_DOMAIN);
  }
  try {
    const h = new URL(process.env.BACKEND_URL || '').hostname;
    if (h && h !== 'localhost' && h !== '127.0.0.1') {
      domainsToClear.add(h);
    }
  } catch {
    // ignore invalid BACKEND_URL
  }

  for (const name of cookieNames) {
    for (const domain of domainsToClear) {
      const clearOpts = {
        httpOnly: baseOpts.httpOnly,
        secure: baseOpts.secure,
        sameSite: baseOpts.sameSite,
        path: '/',
      };
      if (domain) clearOpts.domain = domain;
      res.clearCookie(name, clearOpts);
    }
  }
}

module.exports = {
  parseExpiryToMs,
  getRefreshExpiryDate,
  getBaseCookieOptions,
  setAuthCookies,
  clearAuthCookies,
};
