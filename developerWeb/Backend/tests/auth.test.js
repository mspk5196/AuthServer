const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-dev-jwt-secret-1234567890';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-dev-refresh-secret-1234567890';
process.env.VERIFY_EMAIL_SECRET = process.env.VERIFY_EMAIL_SECRET || 'test-verify-email-secret-1234567890';
process.env.RESET_PASSWORD_SECRET = process.env.RESET_PASSWORD_SECRET || 'test-reset-password-secret-1234567890';
process.env.AES_SECRET_KEY_PASSWORD =
  process.env.AES_SECRET_KEY_PASSWORD ||
  '96FD20C91162FF0D541F9340152820455F7407EA513EE4CC98EC7C5B47B68091';
process.env.AES_IV_PASSWORD =
  process.env.AES_IV_PASSWORD || 'EA9015CDDE6C4755792536FF6E6B34AE';
process.env.FRONTEND_URL = 'http://localhost:4001';
process.env.BACKEND_URL = 'http://localhost:5000';

// Mock DB, Redis, and Mailer before requiring controllers
const mockPool = {
  query: async () => ({ rows: [] }),
  connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  on: () => {},
};
require.cache[require.resolve('../src/config/db')] = {
  id: require.resolve('../src/config/db'),
  filename: require.resolve('../src/config/db'),
  loaded: true,
  exports: mockPool,
};

let sentMails = [];
require.cache[require.resolve('../src/utils/mailer')] = {
  id: require.resolve('../src/utils/mailer'),
  filename: require.resolve('../src/utils/mailer'),
  loaded: true,
  exports: {
    sendMail: async (msg) => { sentMails.push(msg); return { success: true }; },
    emailClient: {},
  },
};

const {
  passwordEncryptAES,
  mfaEncryptAES,
  mfaDecryptAES,
} = require('../src/utils/decryptAES');
const { generateSecret, generateTOTP } = require('../src/utils/totp');
const { verifyDeveloper } = require('../src/controllers/verifyDeveloper');
const authController = require('../src/controllers/authController');
const mfaController = require('../src/controllers/mfaController');
const { verifyDeveloperMFA } = require('../src/utils/mfaHelper');
const { authenticateToken, generateTokens } = require('../src/middleware/auth');

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    cookies: {},
    clearedCookies: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
    cookie(name, val, opts) {
      this.cookies[name] = { val, opts };
      return this;
    },
    clearCookie(name, opts) {
      this.clearedCookies.push({ name, opts });
      return this;
    },
  };
  return res;
}

describe('Developer Backend — AES, Random-IV MFA & verifyDeveloper Security', () => {
  it('throws when AES env vars are missing (no silent fallback)', () => {
    const origKey = process.env.AES_SECRET_KEY_PASSWORD;
    delete process.env.AES_SECRET_KEY_PASSWORD;
    try {
      assert.throws(() => passwordEncryptAES('pw'), /AES_SECRET_KEY_PASSWORD/);
      assert.throws(() => mfaEncryptAES('SECRET'), /AES_SECRET_KEY_PASSWORD/);
    } finally {
      process.env.AES_SECRET_KEY_PASSWORD = origKey;
    }
  });

  it('encrypts developer MFA secrets with a random IV per call and decrypts v1 + legacy', () => {
    const secret = generateSecret();
    const enc1 = mfaEncryptAES(secret);
    const enc2 = mfaEncryptAES(secret);

    assert.ok(enc1.startsWith('v1:'));
    assert.notEqual(enc1, enc2);
    assert.equal(mfaDecryptAES(enc1), secret);
    assert.equal(mfaDecryptAES(passwordEncryptAES(secret)), secret);
  });

  it('verifyDeveloper fails with 500 if VERIFY_EMAIL_SECRET is missing (no hardcoded fallback)', async () => {
    const orig = process.env.VERIFY_EMAIL_SECRET;
    delete process.env.VERIFY_EMAIL_SECRET;
    try {
      const res = createMockRes();
      await verifyDeveloper({ query: { token: 'some.jwt.token' } }, res);
      assert.equal(res.statusCode, 500);
    } finally {
      process.env.VERIFY_EMAIL_SECRET = orig;
    }
  });

  it('verifyDeveloper activates developer on valid token', async () => {
    const queries = [];
    mockPool.query = async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    };

    const token = jwt.sign(
      { id: 'dev-1', email: 'dev@example.com' },
      process.env.VERIFY_EMAIL_SECRET,
      { expiresIn: '1h' }
    );
    const res = createMockRes();
    await verifyDeveloper({ query: { token } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(queries.length, 2);
  });
});

describe('Developer Backend — Login, Password Reset & MFA', () => {
  beforeEach(() => {
    sentMails = [];
  });

  it('developerLogin validates credentials and enforces MFA onboarding when MFA is not yet enabled', async () => {
    const aesPw = passwordEncryptAES('DevPass123!');
    const passwordHash = await bcrypt.hash(aesPw, 10);

    mockPool.query = async (sql) => {
      if (sql.includes('FROM developers WHERE email')) {
        return {
          rows: [{
            id: 'dev-1',
            name: 'Dev User',
            email: 'dev@example.com',
            password_hash: passwordHash,
            email_verified: true,
            is_active: true,
            mfa_enabled: false,
          }],
        };
      }
      if (sql.includes('LEFT JOIN dev_mfa_settings')) {
        return { rows: [{ dev_mfa: false, settings_mfa: false }] };
      }
      return { rows: [] };
    };

    const badRes = createMockRes();
    await authController.developerLogin(
      { body: { email: 'dev@example.com', password: 'WrongPassword' }, headers: {}, ip: '127.0.0.1' },
      badRes
    );
    assert.equal(badRes.statusCode, 401);

    const okRes = createMockRes();
    await authController.developerLogin(
      { body: { email: 'dev@example.com', password: 'DevPass123!' }, headers: {}, ip: '127.0.0.1' },
      okRes
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.success, true);
    assert.equal(okRes.body.mfa_setup_required, true);
    assert.ok(okRes.body.mfa_token);
  });

  it('developerLogin challenges with mfa_required and mfaController.verifyMFALogin succeeds with valid TOTP', async () => {
    const aesPw = passwordEncryptAES('DevPass123!');
    const passwordHash = await bcrypt.hash(aesPw, 10);
    const mfaSecret = generateSecret();
    const encryptedSecret = mfaEncryptAES(mfaSecret);

    mockPool.query = async (sql) => {
      if (sql.includes('FROM developers WHERE email')) {
        return {
          rows: [{
            id: 'dev-1',
            name: 'Dev User',
            email: 'dev@example.com',
            password_hash: passwordHash,
            email_verified: true,
            is_active: true,
            mfa_enabled: true,
          }],
        };
      }
      if (sql.includes('LEFT JOIN dev_mfa_settings')) {
        return { rows: [{ dev_mfa: true, settings_mfa: true }] };
      }
      if (sql.includes('JOIN dev_mfa_settings')) {
        return {
          rows: [{
            id: 'dev-1',
            name: 'Dev User',
            email: 'dev@example.com',
            email_verified: true,
            is_blocked: false,
            mfa_enabled: true,
            secret_encrypted: encryptedSecret,
            backup_codes: [],
          }],
        };
      }
      return { rows: [] };
    };

    const loginRes = createMockRes();
    await authController.developerLogin(
      { body: { email: 'dev@example.com', password: 'DevPass123!' }, headers: {}, ip: '127.0.0.1' },
      loginRes
    );
    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.body.mfa_required, true);
    assert.ok(loginRes.body.mfa_token);

    const mfaRes = createMockRes();
    await mfaController.verifyMFALogin(
      { body: { mfa_token: loginRes.body.mfa_token, code: generateTOTP(mfaSecret) }, headers: {}, ip: '127.0.0.1' },
      mfaRes
    );
    assert.equal(mfaRes.statusCode, 200);
    assert.equal(mfaRes.body.success, true);
    assert.ok(mfaRes.cookies.access_token);
    assert.ok(mfaRes.cookies.refresh_token);
  });

  it('requestPasswordReset and resetPasswordWithToken reset developer password', async () => {
    let savedResetToken = null;
    let updatedPasswordHash = null;

    mockPool.query = async (sql, params) => {
      if (sql.includes('SELECT id, email, name FROM developers WHERE email')) {
        return { rows: [{ id: 'dev-1', name: 'Dev User', email: 'dev@example.com' }] };
      }
      if (sql.includes('INSERT INTO dev_password_reset_tokens')) {
        savedResetToken = params[1];
        return { rows: [] };
      }
      if (sql.includes('FROM dev_password_reset_tokens')) {
        if (params[0] !== savedResetToken) return { rows: [] };
        return { rows: [{ id: 'ver-1', dev_id: 'dev-1', used: false, expires_at: new Date(Date.now() + 60000) }] };
      }
      if (sql.includes('SELECT id, email, name FROM developers WHERE id')) {
        return { rows: [{ id: 'dev-1', email: 'dev@example.com', name: 'Dev User' }] };
      }
      if (sql.includes('LEFT JOIN dev_mfa_settings')) {
        return { rows: [{ dev_mfa: false, settings_mfa: false }] };
      }
      if (sql.includes('UPDATE developers SET password_hash')) {
        updatedPasswordHash = params[0];
        return { rows: [] };
      }
      return { rows: [] };
    };

    const reqRes = createMockRes();
    await authController.requestPasswordReset({ body: { email: 'dev@example.com' } }, reqRes);
    assert.equal(reqRes.statusCode, 200);
    assert.ok(savedResetToken);
    assert.equal(sentMails.length, 1);

    const resetRes = createMockRes();
    await authController.resetPasswordWithToken(
      {
        method: 'POST',
        query: { token: savedResetToken },
        body: { newPassword: 'NewDevPassword123!' },
      },
      resetRes
    );
    assert.equal(resetRes.statusCode, 200);
    assert.equal(resetRes.body.success, true);

    const expectedAes = passwordEncryptAES('NewDevPassword123!');
    assert.ok(await bcrypt.compare(expectedAes, updatedPasswordHash));
  });

  it('verifyDeveloperMFA verifies TOTP against v1 random-IV encrypted secret', async () => {
    const secret = generateSecret();
    const enc = mfaEncryptAES(secret);
    mockPool.query = async () => ({
      rows: [{ mfa_enabled: true, secret_encrypted: enc, backup_codes: [] }],
    });

    const result = await verifyDeveloperMFA('dev-1', generateTOTP(secret));
    assert.equal(result.valid, true);
  });

  it('logout deletes DB refresh token and clears host-only and COOKIE_DOMAIN cookies', async () => {
    const origCookieDomain = process.env.COOKIE_DOMAIN;
    process.env.COOKIE_DOMAIN = '.mspkapps.in';
    let deletedToken = null;

    mockPool.query = async (sql, params) => {
      if (sql.includes('DELETE FROM refresh_tokens')) {
        deletedToken = params[0];
      }
      return { rows: [] };
    };

    try {
      const res = createMockRes();
      await authController.logout(
        { headers: { cookie: 'refresh_token=rt-123; access_token=at-123' }, body: {} },
        res
      );

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(deletedToken, 'rt-123');

      const clearedAccessHostOnly = res.clearedCookies.some(
        (c) => c.name === 'access_token' && c.opts.domain === undefined && c.opts.path === '/'
      );
      const clearedAccessDomain = res.clearedCookies.some(
        (c) => c.name === 'access_token' && c.opts.domain === '.mspkapps.in' && c.opts.path === '/'
      );
      const clearedCpanelDomain = res.clearedCookies.some(
        (c) => c.name === 'cpanel_access_token' && c.opts.domain === '.mspkapps.in'
      );

      assert.equal(clearedAccessHostOnly, true);
      assert.equal(clearedAccessDomain, true);
      assert.equal(clearedCpanelDomain, true);
    } finally {
      if (origCookieDomain === undefined) delete process.env.COOKIE_DOMAIN;
      else process.env.COOKIE_DOMAIN = origCookieDomain;
    }
  });

  it('authenticateToken rejects cpanel_access_token to prevent cross-portal session leakage', () => {
    const { accessToken } = generateTokens({ userId: 'dev-1', email: 'dev@example.com' });

    const rejectedRes = createMockRes();
    let nextCalled = false;
    authenticateToken(
      { headers: { cookie: `cpanel_access_token=${accessToken}` } },
      rejectedRes,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, false);
    assert.equal(rejectedRes.statusCode, 401);

    const acceptedRes = createMockRes();
    authenticateToken(
      { headers: { cookie: `access_token=${accessToken}` } },
      acceptedRes,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true);
  });
});
