const http = require('node:http');
const crypto = require('node:crypto');

const DEFAULT_BASE_URL = 'https://cpanel-backend.mspkapps.in/api/v1';

function signRequest(apiSecret, method, pathname, timestamp, rawBody) {
  const bodyHash = crypto.createHash('sha256').update(rawBody || '').digest('hex');
  const message = `${method.toUpperCase()}:${pathname}:${timestamp}:${bodyHash}`;
  return crypto.createHmac('sha256', apiSecret).update(message).digest('hex');
}

function createProxyHandler({ baseUrl = DEFAULT_BASE_URL, apiKey, apiSecret, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error('MSPK_API_KEY is required');
  if (!apiSecret) throw new Error('MSPK_API_SECRET is required');
  const cleanBase = baseUrl.replace(/\/+$/, '');

  return async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'mspk-auth-proxy' }));
      return;
    }

    try {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks);

      const reqUrl = new URL(req.url, 'http://localhost');
      const targetUrl = new URL(`${cleanBase}/${apiKey}${reqUrl.pathname}${reqUrl.search}`);
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signature = signRequest(apiSecret, req.method, targetUrl.pathname, timestamp, rawBody);

      const headers = {
        'Content-Type': req.headers['content-type'] || 'application/json',
        'X-API-Key': apiKey,
        'X-Timestamp': timestamp,
        'X-Signature': signature,
      };
      if (req.headers.authorization) {
        headers.Authorization = req.headers.authorization;
      }

      const upstream = await fetchImpl(targetUrl.toString(), {
        method: req.method,
        headers,
        body: rawBody.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? rawBody : undefined,
      });

      const respBuf = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
      });
      res.end(respBuf);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'PROXY_ERROR', message: err.message }));
    }
  };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8081);
  const handler = createProxyHandler({
    baseUrl: process.env.MSPK_AUTH_BASE_URL || DEFAULT_BASE_URL,
    apiKey: process.env.MSPK_API_KEY,
    apiSecret: process.env.MSPK_API_SECRET,
  });
  const server = http.createServer(handler);
  server.listen(port, '0.0.0.0', () => {
    console.log(`mspk-auth-proxy listening on :${port}`);
  });
}

module.exports = { signRequest, createProxyHandler };
