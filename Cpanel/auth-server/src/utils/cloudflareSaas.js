'use strict';

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

const getCloudflareConfig = () => {
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
  const zoneId = (process.env.CLOUDFLARE_ZONE_ID || '').trim();
  return {
    enabled: Boolean(apiToken && zoneId),
    apiToken,
    zoneId,
  };
};

const cfFetch = async (path, { method = 'GET', body } = {}) => {
  const { enabled, apiToken, zoneId } = getCloudflareConfig();
  if (!enabled) return { enabled: false };

  const resp = await fetch(`${CF_API_BASE}/zones/${encodeURIComponent(zoneId)}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await resp.json().catch(() => null);
  return { enabled: true, ok: resp.ok, status: resp.status, data };
};

const getCustomHostname = async (hostname) => {
  const res = await cfFetch(`/custom_hostnames?hostname=${encodeURIComponent(hostname)}`);
  if (!res.enabled) return { enabled: false };
  const record = Array.isArray(res.data?.result) ? res.data.result[0] || null : null;
  return { enabled: true, ok: res.ok, record };
};

const registerCustomHostname = async (hostname) => {
  const res = await cfFetch('/custom_hostnames', {
    method: 'POST',
    body: {
      hostname,
      ssl: {
        method: 'http',
        type: 'dv',
        settings: { min_tls_version: '1.2' },
      },
    },
  });
  if (!res.enabled) return { enabled: false };

  if (res.ok && res.data?.result) {
    return { enabled: true, ok: true, record: res.data.result };
  }

  // Handle already-registered hostname idempotently
  const alreadyExists =
    res.status === 409 ||
    (Array.isArray(res.data?.errors) && res.data.errors.some((e) => e.code === 1406));
  if (alreadyExists) {
    return getCustomHostname(hostname);
  }

  const msg = res.data?.errors?.[0]?.message || 'Cloudflare custom hostname registration failed';
  return { enabled: true, ok: false, error: msg };
};

const deleteCustomHostname = async (hostname) => {
  const existing = await getCustomHostname(hostname);
  if (!existing.enabled) return { enabled: false };
  if (!existing.record?.id) return { enabled: true, ok: true, deleted: false };

  const del = await cfFetch(`/custom_hostnames/${encodeURIComponent(existing.record.id)}`, {
    method: 'DELETE',
  });
  return { enabled: true, ok: del.ok, deleted: del.ok };
};

module.exports = {
  getCloudflareConfig,
  getCustomHostname,
  registerCustomHostname,
  deleteCustomHostname,
};
