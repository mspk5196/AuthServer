const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { createProxyHandler } = require('./server');

describe('mspk-auth-proxy', () => {
  it('signs incoming unsigned requests with HMAC-SHA256 and forwards Authorization header', async () => {
    const apiKey = 'ak_proxy_123';
    const apiSecret = 'as_proxy_secret_456';
    let capturedUrl = null;
    let capturedInit = null;

    const fakeFetch = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return new Response(JSON.stringify({ success: true, valid: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const handler = createProxyHandler({
      baseUrl: 'https://auth.example.com/api/v1',
      apiKey,
      apiSecret,
      fetchImpl: fakeFetch,
    });

    const payload = Buffer.from('{"token":"jwt-123"}');
    const req = Readable.from([payload]);
    req.method = 'POST';
    req.url = '/auth/verify-token';
    req.headers = {
      'content-type': 'application/json',
      authorization: 'Bearer jwt-123',
    };

    let status = null;
    let body = '';
    const res = {
      writeHead(code) { status = code; },
      end(buf) { body = buf.toString('utf8'); },
    };

    await handler(req, res);

    assert.equal(status, 200);
    assert.equal(capturedUrl, 'https://auth.example.com/api/v1/ak_proxy_123/auth/verify-token');
    assert.equal(capturedInit.headers['X-API-Key'], apiKey);
    assert.equal(capturedInit.headers.Authorization, 'Bearer jwt-123');

    const bodyHash = crypto.createHash('sha256').update(payload).digest('hex');
    const expectedSig = crypto
      .createHmac('sha256', apiSecret)
      .update(`POST:/api/v1/ak_proxy_123/auth/verify-token:${capturedInit.headers['X-Timestamp']}:${bodyHash}`)
      .digest('hex');
    assert.equal(capturedInit.headers['X-Signature'], expectedSig);
    assert.deepEqual(JSON.parse(body), { success: true, valid: true });
  });
});
