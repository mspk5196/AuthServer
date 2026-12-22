const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-1234567890';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-key-1234567890';
process.env.AES_SECRET_KEY_PASSWORD =
  process.env.AES_SECRET_KEY_PASSWORD ||
  '96FD20C91162FF0D541F9340152820455F7407EA513EE4CC98EC7C5B47B68091';
process.env.AES_IV_PASSWORD =
  process.env.AES_IV_PASSWORD || 'EA9015CDDE6C4755792536FF6E6B34AE';
process.env.BACKEND_URL = 'http://localhost:5002';

// Mock DB, Redis, and Email Service Client before requiring controllers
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

let sentEmails = [];
require.cache[require.resolve('../src/utils/emailServiceClient')] = {
  id: require.resolve('../src/utils/emailServiceClient'),
  filename: require.resolve('../src/utils/emailServiceClient'),
  loaded: true,
  exports: {
    send: async (msg) => { sentEmails.push(msg); return { success: true }; },
    sendDevEmail: async (msg) => { sentEmails.push(msg); return { success: true }; },
    sendAppUserEmail: async (msg) => { sentEmails.push(msg); return { success: true }; },
    sendAppMail: async (msg) => { sentEmails.push(msg); return { success: true }; },
  },
};

const {
  passwordEncryptAES,
  passwordDecryptAES,
  mfaEncryptAES,
  mfaDecryptAES,
} = require('../src/utils/decryptAES');
const {
  generateSecret,
  generateTOTP,
  verifyTOTP,
  generateBackupCodes,
  verifyBackupCode,
} = require('../src/utils/totp');
const { verifyUserMFA } = require('../src/utils/mfaHelper');
const publicApi = require('../src/controllers/publicApiController');

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
    send(data) {
      this.body = data;
      return this;
    },
  };
  return res;
}

describe('CPanel Auth Server — AES & MFA Encryption', () => {
  it('requires AES_SECRET_KEY_PASSWORD and AES_IV_PASSWORD without silent fallback', () => {
    const origKey = process.env.AES_SECRET_KEY_PASSWORD;
    delete process.env.AES_SECRET_KEY_PASSWORD;
    try {
      assert.throws(() => passwordEncryptAES('hello'), /AES_SECRET_KEY_PASSWORD/);
      assert.throws(() => mfaEncryptAES('JBSWY3DPEHPK3PXP'), /AES_SECRET_KEY_PASSWORD/);
    } finally {
      process.env.AES_SECRET_KEY_PASSWORD = origKey;
    }
  });

  it('encrypts MFA secrets with a unique random IV per call and decrypts both v1 and legacy', () => {
    const secret = generateSecret();
    const enc1 = mfaEncryptAES(secret);
    const enc2 = mfaEncryptAES(secret);

    assert.ok(enc1.startsWith('v1:'));
    assert.ok(enc2.startsWith('v1:'));
    assert.notEqual(enc1, enc2, 'Each MFA encryption must use a fresh random IV');
    assert.equal(mfaDecryptAES(enc1), secret);
    assert.equal(mfaDecryptAES(enc2), secret);

    const legacy = passwordEncryptAES(secret);
    assert.ok(!legacy.startsWith('v1:'));
    assert.equal(mfaDecryptAES(legacy), secret);
    assert.equal(passwordDecryptAES(legacy), secret);
  });
});

describe('CPanel Auth Server — TOTP & Backup Codes', () => {
  it('verifies valid TOTP codes and rejects invalid ones', () => {
    const secret = generateSecret();
    const validCode = generateTOTP(secret);
    assert.equal(verifyTOTP(secret, validCode), true);
    assert.equal(verifyTOTP(secret, '000000'), false);
    assert.equal(verifyTOTP(secret, 'abc'), false);
  });

  it('verifies single-use backup codes and marks them used', async () => {
    const { plainCodes, hashedRecords } = await generateBackupCodes(4);
    assert.equal(plainCodes.length, 4);

    const first = await verifyBackupCode(plainCodes[0], hashedRecords);
    assert.equal(first.valid, true);

    const reuse = await verifyBackupCode(plainCodes[0], first.updatedCodes);
    assert.equal(reuse.valid, false);
  });
});

describe('CPanel Auth Server — Login, Password Reset & MFA Controllers', () => {
  beforeEach(() => {
    sentEmails = [];
  });

  it('registerUser succeeds when optional username and name are omitted', async () => {
    let insertedParams = null;
    mockPool.query = async (sql, params) => {
      if (sql.includes('INSERT INTO users')) {
        insertedParams = params;
        return {
          rows: [{
            id: 'user-new-1',
            email: params[1],
            name: params[3],
            username: params[4],
            email_verified: false,
            created_at: new Date(),
            extra: {},
          }],
        };
      }
      return { rows: [] };
    };

    const res = createMockRes();
    await publicApi.registerUser(
      {
        body: { email: 'NewUser@Example.com', password: 'Password123!' },
        devApp: { id: 'app-1', app_name: 'TestApp', allow_email_signin: true, support_email: 'support@example.com' },
      },
      res
    );

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(insertedParams[1], 'newuser@example.com');
    assert.equal(insertedParams[3], null);
    assert.equal(insertedParams[4], null);
  });

  it('loginUser rejects missing credentials and disabled email signin', async () => {
    const res1 = createMockRes();
    await publicApi.loginUser(
      { body: {}, devApp: { id: 'app-1', allow_email_signin: true } },
      res1
    );
    assert.equal(res1.statusCode, 400);

    const res2 = createMockRes();
    await publicApi.loginUser(
      { body: { email: 'a@b.com', password: 'secret' }, devApp: { id: 'app-1', allow_email_signin: false } },
      res2
    );
    assert.equal(res2.statusCode, 403);
  });

  it('loginUser issues tokens for valid credentials when MFA is not required', async () => {
    const passwordHash = await bcrypt.hash('MyPass123!', 10);
    mockPool.query = async (sql) => {
      if (sql.includes('FROM users WHERE app_id')) {
        return {
          rows: [{
            id: 'user-1',
            app_id: 'app-1',
            email: 'user@example.com',
            name: 'Test User',
            password_hash: passwordHash,
            is_blocked: false,
            is_deleted: false,
            email_verified: true,
            mfa_enabled: false,
          }],
        };
      }
      if (sql.includes('FROM user_mfa_settings')) return { rows: [] };
      return { rows: [] };
    };

    const res = createMockRes();
    await publicApi.loginUser(
      {
        body: { email: 'user@example.com', password: 'MyPass123!' },
        devApp: {
          id: 'app-1',
          app_name: 'TestApp',
          allow_email_signin: true,
          mfa_policy: 'optional',
          developer_id: 'dev-1',
        },
        headers: {},
        ip: '127.0.0.1',
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.ok(res.body.data.access_token);
    assert.ok(res.body.data.refresh_token);
  });

  it('loginUser returns mfa_required and verifyMFALogin completes login with v1 random-IV secret', async () => {
    const passwordHash = await bcrypt.hash('MyPass123!', 10);
    const mfaSecret = generateSecret();
    const encryptedSecret = mfaEncryptAES(mfaSecret);

    mockPool.query = async (sql) => {
      if (sql.includes('FROM users WHERE app_id')) {
        return {
          rows: [{
            id: 'user-1',
            app_id: 'app-1',
            email: 'user@example.com',
            name: 'Test User',
            password_hash: passwordHash,
            is_blocked: false,
            is_deleted: false,
            email_verified: true,
            mfa_enabled: true,
          }],
        };
      }
      if (sql.includes('FROM users WHERE id = $1')) {
        return {
          rows: [{
            id: 'user-1',
            app_id: 'app-1',
            email: 'user@example.com',
            name: 'Test User',
            is_blocked: false,
            is_deleted: false,
          }],
        };
      }
      if (sql.includes('FROM user_mfa_settings')) {
        return {
          rows: [{ mfa_enabled: true, secret_encrypted: encryptedSecret, backup_codes: [] }],
        };
      }
      return { rows: [] };
    };

    const loginRes = createMockRes();
    await publicApi.loginUser(
      {
        body: { email: 'user@example.com', password: 'MyPass123!' },
        devApp: { id: 'app-1', allow_email_signin: true, mfa_policy: 'optional', developer_id: 'dev-1' },
        headers: {},
      },
      loginRes
    );

    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.body.mfa_required, true);
    assert.ok(loginRes.body.mfa_token);

    // Invalid TOTP should fail with 401
    const badMfaRes = createMockRes();
    await publicApi.verifyMFALogin(
      {
        body: { mfa_token: loginRes.body.mfa_token, code: '000000' },
        devApp: { id: 'app-1', developer_id: 'dev-1' },
        headers: {},
      },
      badMfaRes
    );
    assert.equal(badMfaRes.statusCode, 401);

    // Valid TOTP should succeed
    const validCode = generateTOTP(mfaSecret);
    const okMfaRes = createMockRes();
    await publicApi.verifyMFALogin(
      {
        body: { mfa_token: loginRes.body.mfa_token, code: validCode },
        devApp: { id: 'app-1', developer_id: 'dev-1' },
        headers: {},
      },
      okMfaRes
    );
    assert.equal(okMfaRes.statusCode, 200);
    assert.equal(okMfaRes.body.success, true);
    assert.ok(okMfaRes.body.data.access_token);
  });

  it('requestPasswordReset and completePasswordReset handle token creation and password update', async () => {
    let insertedResetToken = null;
    let updatedPasswordHash = null;

    mockPool.query = async (sql, params) => {
      if (sql.includes('SELECT id, email, name FROM users')) {
        return { rows: [{ id: 'user-1', email: 'user@example.com', name: 'Test User' }] };
      }
      if (sql.includes('INSERT INTO password_resets')) {
        insertedResetToken = params[1];
        return { rows: [] };
      }
      if (sql.includes('FROM password_resets pr')) {
        if (params[0] !== insertedResetToken) return { rows: [] };
        return {
          rows: [{
            id: 'pr-1',
            user_id: 'user-1',
            password_hash: 'old-hash',
            email: 'user@example.com',
            app_id: 'app-1',
            app_name: 'TestApp',
            support_email: 'support@example.com',
          }],
        };
      }
      if (sql.includes('UPDATE users SET password_hash')) {
        updatedPasswordHash = params[0];
        return { rows: [] };
      }
      return { rows: [] };
    };

    const reqRes = createMockRes();
    await publicApi.requestPasswordReset(
      {
        body: { email: 'user@example.com' },
        devApp: { id: 'app-1', app_name: 'TestApp', support_email: 'support@example.com' },
      },
      reqRes
    );
    assert.equal(reqRes.statusCode, 200);
    assert.ok(insertedResetToken);
    assert.equal(sentEmails.length, 1);

    const completeRes = createMockRes();
    await publicApi.completePasswordReset(
      {
        query: { token: insertedResetToken },
        body: { new_password: 'NewSecurePassword123' },
      },
      completeRes
    );
    assert.equal(completeRes.statusCode, 200);
    assert.equal(completeRes.body.success, true);
    assert.ok(await bcrypt.compare('NewSecurePassword123', updatedPasswordHash));
  });

  it('verifyUserMFA verifies TOTP using mfaDecryptAES', async () => {
    const secret = generateSecret();
    const enc = mfaEncryptAES(secret);
    mockPool.query = async () => ({
      rows: [{ mfa_enabled: true, secret_encrypted: enc, backup_codes: [] }],
    });

    const result = await verifyUserMFA('user-1', generateTOTP(secret));
    assert.equal(result.valid, true);
  });
});
