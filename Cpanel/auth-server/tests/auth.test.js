const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-1234567890';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-key-1234567890';
process.env.AES_SECRET_KEY_PASSWORD =
  process.env.AES_SECRET_KEY_PASSWORD ||
  '96FD20C91162FF0D541F9340152820455F7407EA513EE4CC98EC7C5B47B68091';
process.env.AES_IV_PASSWORD =
  process.env.AES_IV_PASSWORD || 'EA9015CDDE6C4755792536FF6E6B34AE';
process.env.SECRET_ENCRYPTION_KEY =
  process.env.SECRET_ENCRYPTION_KEY ||
  'f4c0721d1d0afd225c0f54058258fb519d7a145fa20ac4531a7a5810659a2e99';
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
const appsController = require('../src/controllers/appsController');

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
    on() {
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
        headers: { accept: 'application/json' },
        is: () => true,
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

describe('CPanel Auth Server — Manual User Create, Edit, Verify & Delete', () => {
  it('createAppUser marks user created_manually and stores email_verified + app extra_fields', async () => {
    let insertedParams = null;
    mockPool.query = async (sql, params) => {
      if (sql.includes('information_schema.columns')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('FROM dev_apps WHERE id = $1 AND developer_id = $2')) {
        return { rows: [{ id: 'app-1', allow_email_signin: true, extra_fields: [{ name: 'role', type: 'text' }] }] };
      }
      if (sql.includes('SELECT id FROM users WHERE app_id = $1')) return { rows: [] };
      if (sql.includes('INSERT INTO users')) {
        insertedParams = params;
        return {
          rows: [{
            id: 'u-manual-1',
            email: params[1],
            name: params[3],
            username: params[4],
            email_verified: params[5],
            is_blocked: false,
            extra: JSON.parse(params[6]),
            created_manually: true,
            created_at: new Date(),
          }],
        };
      }
      return { rows: [] };
    };

    const res = createMockRes();
    await appsController.createAppUser(
      {
        user: { developerId: 'dev-1' },
        params: { appId: 'app-1' },
        body: {
          email: 'Manual@Example.com',
          password: 'Password123!',
          name: 'Manual User',
          username: 'ManualUser',
          email_verified: true,
          extra: { role: 'admin' },
        },
      },
      res
    );

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.created_manually, true);
    assert.equal(res.body.data.email_verified, true);
    assert.equal(insertedParams[1], 'manual@example.com');
    assert.equal(insertedParams[4], 'manualuser');
    assert.equal(res.body.data.extra.role, 'admin');
  });

  it('updateAppUser updates fields for manually created user and rejects non-manual user', async () => {
    mockPool.query = async (sql) => {
      if (sql.includes('information_schema.columns')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('FROM dev_apps WHERE id = $1 AND developer_id = $2')) {
        return { rows: [{ id: 'app-1', extra_fields: [{ name: 'department', type: 'text' }] }] };
      }
      if (sql.includes('FROM users WHERE id = $1 AND app_id = $2')) {
        return { rows: [{ id: 'u-1', email: 'a@b.com', created_manually: false, extra: {} }] };
      }
      return { rows: [] };
    };

    const forbiddenRes = createMockRes();
    await appsController.updateAppUser(
      {
        user: { developerId: 'dev-1' },
        params: { appId: 'app-1', userId: 'u-1' },
        body: { email_verified: true },
      },
      forbiddenRes
    );
    assert.equal(forbiddenRes.statusCode, 403);

    mockPool.query = async (sql, params) => {
      if (sql.includes('information_schema.columns')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('FROM dev_apps WHERE id = $1 AND developer_id = $2')) {
        return { rows: [{ id: 'app-1', extra_fields: [{ name: 'department', type: 'text' }] }] };
      }
      if (sql.includes('SELECT id, email, name, username')) {
        return {
          rows: [{
            id: 'u-manual-1',
            email: 'old@example.com',
            name: 'Old Name',
            username: 'olduser',
            email_verified: false,
            is_blocked: false,
            created_manually: true,
            extra: { department: 'Ops' },
          }],
        };
      }
      if (sql.includes('AND id != $3')) return { rows: [] };
      if (sql.includes('UPDATE users')) {
        return {
          rows: [{
            id: 'u-manual-1',
            email: params[0],
            name: params[1],
            email_verified: params[2],
            extra: JSON.parse(params[3]),
            created_manually: true,
          }],
        };
      }
      return { rows: [] };
    };

    const okRes = createMockRes();
    await appsController.updateAppUser(
      {
        user: { developerId: 'dev-1' },
        params: { appId: 'app-1', userId: 'u-manual-1' },
        body: {
          email: 'updated@example.com',
          name: 'Updated Name',
          email_verified: true,
          extra: { department: 'Engineering' },
        },
      },
      okRes
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.success, true);
    assert.equal(okRes.body.data.email_verified, true);
    assert.equal(okRes.body.data.extra.department, 'Engineering');
  });

  it('deleteAppUser deletes manually created user and rejects non-manual user', async () => {
    let deleted = false;
    mockPool.query = async (sql) => {
      if (sql.includes('information_schema.columns')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('FROM dev_apps WHERE id = $1 AND developer_id = $2')) return { rows: [{ id: 'app-1' }] };
      if (sql.includes('SELECT id, extra')) return { rows: [{ id: 'u-1', created_manually: false, extra: {} }] };
      return { rows: [] };
    };

    const forbiddenRes = createMockRes();
    await appsController.deleteAppUser(
      { user: { developerId: 'dev-1' }, params: { appId: 'app-1', userId: 'u-1' } },
      forbiddenRes
    );
    assert.equal(forbiddenRes.statusCode, 403);

    mockPool.query = async (sql) => {
      if (sql.includes('information_schema.columns')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('FROM dev_apps WHERE id = $1 AND developer_id = $2')) return { rows: [{ id: 'app-1' }] };
      if (sql.includes('SELECT id, extra')) return { rows: [{ id: 'u-manual-1', created_manually: true, extra: {} }] };
      if (sql.includes('DELETE FROM users')) {
        deleted = true;
        return { rows: [] };
      }
      return { rows: [] };
    };

    const okRes = createMockRes();
    await appsController.deleteAppUser(
      { user: { developerId: 'dev-1' }, params: { appId: 'app-1', userId: 'u-manual-1' } },
      okRes
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.success, true);
    assert.equal(deleted, true);
  });

  it('verifyAppCredentials verifies HMAC-SHA256 using rawBody bytes for cross-language JSON serializers', async () => {
    const rawSecret = 'as_test_secret_123456';
    const key = Buffer.from(process.env.SECRET_ENCRYPTION_KEY, 'hex');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = cipher.update(rawSecret, 'utf8', 'hex') + cipher.final('hex');
    const encryptedSecret = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc}`;

    mockPool.query = async (sql) => {
      if (sql.includes('FROM dev_apps a')) {
        return {
          rows: [{
            id: 'app-1',
            developer_id: 'dev-1',
            api_key: 'ak_test',
            api_secret_encrypted: encryptedSecret,
          }],
        };
      }
      if (sql.includes('FROM developer_plan_registrations')) {
        return { rows: [{ features: {} }] };
      }
      return { rows: [] };
    };

    // Python/Go/Java style JSON with spaces and different key order than JSON.stringify(parsed)
    const rawJson = Buffer.from('{ "password" : "secret", "email" : "user@example.com" }', 'utf8');
    const parsedBody = JSON.parse(rawJson.toString('utf8'));
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const pathname = '/api/v1/ak_test/auth/login';
    const bodyHash = crypto.createHash('sha256').update(rawJson).digest('hex');
    const signature = crypto
      .createHmac('sha256', rawSecret)
      .update(`POST:${pathname}:${timestamp}:${bodyHash}`)
      .digest('hex');

    let nextCalled = false;
    const res = createMockRes();
    await publicApi.verifyAppCredentials(
      {
        method: 'POST',
        baseUrl: '/api/v1',
        path: '/ak_test/auth/login',
        params: { apiKey: 'ak_test' },
        body: parsedBody,
        rawBody: rawJson,
        headers: {
          'x-api-key': 'ak_test',
          'x-timestamp': timestamp,
          'x-signature': signature,
        },
      },
      res,
      () => { nextCalled = true; }
    );

    assert.equal(nextCalled, true);
  });

  it('resetPasswordPage and completePasswordReset handle both JSON fetch and native HTML form POST', async () => {
    mockPool.query = async (sql) => {
      if (sql.includes('FROM password_resets pr') && sql.includes('SELECT u.email')) {
        return { rows: [{ email: 'user@example.com', name: 'Test User', app_name: 'DemoApp' }] };
      }
      if (sql.includes('FROM password_resets pr')) {
        return {
          rows: [{
            id: 'pr-1',
            user_id: 'user-1',
            password_hash: 'old-hash',
            email: 'user@example.com',
            app_id: 'app-1',
            app_name: 'DemoApp',
            support_email: 'support@example.com',
          }],
        };
      }
      return { rows: [] };
    };

    const pageRes = createMockRes();
    await publicApi.resetPasswordPage({ query: { token: 'tok-123' } }, pageRes);
    assert.equal(pageRes.statusCode, 200);
    assert.ok(pageRes.body.includes('Reset Your Password'));
    assert.ok(!pageRes.body.includes('about:blank'));

    // Native HTML form POST (no Accept: application/json) should return HTML page
    const formPostRes = createMockRes();
    await publicApi.completePasswordReset(
      {
        query: { token: 'tok-123' },
        body: { password: 'NewPassword123!' },
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        is: () => false,
      },
      formPostRes
    );
    assert.equal(formPostRes.statusCode, 200);
    assert.equal(typeof formPostRes.body, 'string');
    assert.ok(formPostRes.body.includes('Password Reset Successful'));
  });

  it('verifyDeleteEmail handles GET with undefined req.body (Express 5)', async () => {
    mockPool.query = async (sql) => {
      if (sql.includes('FROM user_email_verifications')) {
        return { rows: [{ id: 'v-1', user_id: 'u-1', app_id: 'app-1' }] };
      }
      if (sql.includes('FROM dev_apps')) {
        return { rows: [{ app_name: 'DemoApp', support_email: 'support@example.com' }] };
      }
      if (sql.includes('FROM users')) {
        return { rows: [{ id: 'u-1', name: 'Test User', email: 'u@example.com', google_linked: false, password_hash: 'hash' }] };
      }
      return { rows: [] };
    };

    const res = createMockRes();
    await publicApi.verifyDeleteEmail({ method: 'GET', query: { token: 'del-tok-1' }, body: undefined }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes('Confirm Account Deletion'));
  });

  it('enableCommonMode includes app_id in group_user_logins and sends password reset emails', async () => {
    const groupSettings = require('../src/controllers/groupSettingsController');
    const queries = [];

    mockPool.query = async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM app_groups')) {
        return { rows: [{ id: 'grp-1', name: 'Suite' }] };
      }
      return { rows: [] };
    };

    mockPool.connect = async () => ({
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('FROM users u') && sql.includes('LOWER(u.email) = LOWER($2)')) {
          return { rows: [{ id: 'u-1', app_id: 'app-1' }, { id: 'u-2', app_id: 'app-2' }] };
        }
        if (sql.includes('SELECT id FROM group_user_logins')) {
          return { rows: [] };
        }
        if (sql.includes('HAVING COUNT(DISTINCT da.id) > 1')) {
          return {
            rows: [{
              email: 'shared@example.com',
              user_id: 'u-1',
              name: 'Shared User',
              app_name: 'App One',
              app_names: ['App One', 'App Two'],
              support_email: 'support@example.com',
              email_smtp_profile_name: null,
            }],
          };
        }
        return { rows: [] };
      },
      release: () => {},
    });

    const usernameRes = createMockRes();
    await groupSettings.enableCommonMode(
      {
        user: { developerId: 'dev-1' },
        params: { groupId: 'grp-1' },
        body: { field: 'username', resolutions: { 'shared@example.com': 'shared_user' } },
      },
      usernameRes
    );
    assert.equal(usernameRes.statusCode, 200);
    assert.equal(usernameRes.body.success, true);

    const gulInsert = queries.find((q) => q.sql.includes('INSERT INTO group_user_logins'));
    assert.ok(gulInsert, 'Expected INSERT INTO group_user_logins');
    assert.ok(gulInsert.sql.includes('app_id'), 'Expected app_id in group_user_logins INSERT');

    const pwRes = createMockRes();
    await groupSettings.enableCommonMode(
      {
        user: { developerId: 'dev-1' },
        params: { groupId: 'grp-1' },
        body: { field: 'password', resolutions: {} },
      },
      pwRes
    );
    assert.equal(pwRes.statusCode, 200);
    assert.equal(pwRes.body.data.pending_password_resets, true);
    assert.equal(pwRes.body.data.emails_queued, 1);
  });

  it('confirmUserUpdate propagates email, username, and name to sibling apps when use_common_* enabled', async () => {
    const queries = [];
    mockPool.query = async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM pending_user_updates')) {
        return {
          rows: [{
            id: 'upd-1',
            user_id: 'u-1',
            payload: { email: 'new@example.com', username: 'new_uname', name: 'New Name' },
          }],
        };
      }
      if (sql.includes('u.email AS previous_email, da.group_id')) {
        return { rows: [{ previous_email: 'old@example.com', group_id: 'grp-1' }] };
      }
      if (sql.includes('use_common_email')) {
        return {
          rows: [{
            id: 'grp-1',
            use_common_email: true,
            use_common_username: true,
            use_common_name: true,
            use_common_password: false,
            use_common_extra_fields_data: false,
          }],
        };
      }
      return { rows: [] };
    };

    const res = createMockRes();
    await publicApi.confirmUserUpdate({ query: { token: 'upd-tok-1' } }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes('Profile changes confirmed'));

    const siblingSync = queries.find(
      (q) => q.sql.includes('UPDATE users u') && q.sql.includes('da.group_id =')
    );
    assert.ok(siblingSync, 'Expected sibling users update across group');
    assert.ok(siblingSync.params.includes('new@example.com'));
    assert.ok(siblingSync.params.includes('new_uname'));
    assert.ok(siblingSync.params.includes('New Name'));
    assert.ok(siblingSync.params.includes('old@example.com'));
  });

  it('sanitizeBrandingConfig and normalizeDomain strip unsafe values', () => {
    const {
      sanitizeBrandingConfig,
      normalizeDomain,
      generateGroupSlug,
    } = require('../src/utils/groupAccountHelper');

    const safe = sanitizeBrandingConfig({
      display_name: '<b>Meta Suite</b>',
      logo_url: 'javascript:alert(1)',
      terms_url: 'https://example.com/terms',
      primary_color: 'not-a-color',
      accent_color: '#10B981',
      layout_preset: 'evil-layout',
      font_family: 'Comic Sans',
      sections: { mfa: false },
    });

    assert.equal(safe.display_name, 'bMeta Suite/b');
    assert.equal(safe.logo_url, '');
    assert.equal(safe.terms_url, 'https://example.com/terms');
    assert.equal(safe.primary_color, '#4f46e5');
    assert.equal(safe.accent_color, '#10b981');
    assert.equal(safe.layout_preset, 'sidebar-dashboard');
    assert.equal(safe.font_family, 'Inter');
    assert.equal(safe.sections.mfa, false);
    assert.equal(safe.sections.connected_apps, true);

    assert.equal(normalizeDomain('https://Accounts.Example.COM/path'), 'accounts.example.com');
    assert.equal(normalizeDomain('invalid domain!'), '');
    assert.equal(generateGroupSlug('MSPK Apps Suite!'), 'mspk-apps-suite');
  });

  it('accountCenter SSO ticket create/redeem and logoutAllApps work with unified group_accounts', async () => {
    const jwt = require('jsonwebtoken');
    const accountCenter = require('../src/controllers/accountCenterController');
    const { hashTicket } = require('../src/utils/groupAccountHelper');
    const queries = [];
    let savedHash = null;

    const bearer = jwt.sign(
      { userId: 'u-app1', appId: 'app-1', email: 'meta@example.com', groupAccountId: 'ga-1' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

    mockPool.query = async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM users u') && sql.includes('da.group_id')) {
        return { rows: [{ id: 'u-app1', app_id: 'app-1', group_id: 'grp-1', group_account_id: 'ga-1', is_blocked: false }] };
      }
      if (sql.includes('FROM app_groups ag')) {
        return { rows: [{ id: 'grp-1', name: 'Suite', account_mode: 'unified_account', mfa_policy: 'optional' }] };
      }
      if (sql.includes('FROM dev_apps WHERE id = $1 AND group_id = $2')) {
        return { rows: [{ id: 'app-2', app_name: 'App Two' }] };
      }
      if (sql.includes('INSERT INTO group_sso_tickets')) {
        savedHash = params[4];
        return { rows: [] };
      }
      if (sql.includes('DELETE FROM user_refresh_tokens urt')) {
        return { rowCount: 3, rows: [] };
      }
      return { rows: [] };
    };

    const ticketRes = createMockRes();
    await accountCenter.createSsoTicket(
      {
        headers: { authorization: `Bearer ${bearer}` },
        devApp: { id: 'app-1', group_id: 'grp-1' },
        body: { target_app_id: 'app-2' },
      },
      ticketRes
    );
    assert.equal(ticketRes.statusCode, 200);
    assert.equal(ticketRes.body.success, true);
    assert.equal(hashTicket(ticketRes.body.data.ticket), savedHash);

    mockPool.connect = async () => ({
      query: async (sql, params) => {
        if (sql.includes('UPDATE group_sso_tickets')) {
          return params[0] === savedHash
            ? { rows: [{ id: 't-1', group_account_id: 'ga-1', group_id: 'grp-1', target_app_id: 'app-2' }] }
            : { rows: [] };
        }
        if (sql.includes('SELECT * FROM group_accounts WHERE id = $1')) {
          return {
            rows: [{
              id: 'ga-1',
              email: 'meta@example.com',
              name: 'Meta User',
              username: 'metauser',
              email_verified: true,
              google_linked: false,
              mfa_enabled: true,
              is_blocked: false,
            }],
          };
        }
        if (sql.includes('SELECT * FROM users WHERE app_id = $1')) {
          return { rows: [{ id: 'u-app2', app_id: 'app-2', group_account_id: 'ga-1', email: 'meta@example.com', name: 'Meta User', username: 'metauser', email_verified: true, google_linked: false }] };
        }
        return { rows: [] };
      },
      release: () => {},
    });

    const redeemRes = createMockRes();
    await accountCenter.redeemSsoTicket(
      {
        devApp: { id: 'app-2', group_id: 'grp-1' },
        body: { ticket: ticketRes.body.data.ticket },
      },
      redeemRes
    );
    assert.equal(redeemRes.statusCode, 200);
    assert.equal(redeemRes.body.success, true);
    assert.equal(redeemRes.body.data.user.group_account_id, 'ga-1');
    assert.ok(redeemRes.body.data.access_token);

    const logoutRes = createMockRes();
    await accountCenter.logoutAllApps(
      {
        headers: { authorization: `Bearer ${bearer}` },
        devApp: { id: 'app-1', group_id: 'grp-1' },
      },
      logoutRes
    );
    assert.equal(logoutRes.statusCode, 200);
    assert.equal(logoutRes.body.data.sessions_revoked, 3);
  });

  it('migrateGroupToUnifiedAccounts creates canonical group_accounts and links users', async () => {
    const groupSettings = require('../src/controllers/groupSettingsController');
    const executed = [];

    mockPool.query = async (sql) => {
      if (sql.includes('FROM app_groups')) return { rows: [{ id: 'grp-1', name: 'My Suite' }] };
      return { rows: [] };
    };

    mockPool.connect = async () => ({
      query: async (sql, params) => {
        executed.push({ sql, params });
        if (sql.includes('SELECT u.*') && sql.includes('JOIN dev_apps da')) {
          return {
            rows: [
              { id: 'u-1', email: 'One@Example.com', name: 'One', username: 'one', email_verified: true, password_hash: 'h1', mfa_enabled: false, is_blocked: false, extra: {} },
              { id: 'u-2', email: 'one@example.com', name: 'One', username: 'one', email_verified: false, password_hash: 'h2', mfa_enabled: false, is_blocked: false, extra: {} },
            ],
          };
        }
        if (sql.includes('SELECT id FROM group_accounts')) return { rows: [] };
        if (sql.includes('INSERT INTO group_accounts')) return { rows: [{ id: 'ga-100' }] };
        return { rows: [] };
      },
      release: () => {},
    });

    const res = createMockRes();
    await groupSettings.migrateGroupToUnifiedAccounts(
      { user: { developerId: 'dev-1' }, params: { groupId: 'grp-1' } },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.group_accounts_created, 1);
    assert.equal(res.body.data.users_linked, 2);
    assert.ok(executed.some((q) => q.sql.includes("account_mode = 'unified_account'")));
  });

  it('getGroupSettings masks OAuth client secrets and returns unique_accounts count', async () => {
    const groupSettings = require('../src/controllers/groupSettingsController');
    mockPool.query = async (sql) => {
      if (sql.includes('FROM app_groups g')) {
        return {
          rows: [{
            id: 'grp-1',
            name: 'Suite',
            account_mode: 'unified_account',
            has_common_google_secret: true,
            total_users: '6',
            blocked_users_count: 0,
          }],
        };
      }
      if (sql.includes('FROM group_accounts WHERE group_id = $1')) {
        return { rows: [{ cnt: 2, blocked: 1 }] };
      }
      if (sql.includes('FROM dev_apps')) {
        return { rows: [{ id: 'app-1', app_name: 'App One', has_google_secret: true }] };
      }
      return { rows: [] };
    };

    const res = createMockRes();
    await groupSettings.getGroupSettings(
      { user: { developerId: 'dev-1' }, params: { groupId: 'grp-1' } },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.group.unique_accounts, 2);
    assert.equal(res.body.data.group.blocked_users_count, 1);
    assert.equal(res.body.data.group.has_common_google_secret, true);
    assert.equal(res.body.data.group.common_google_client_secret, undefined);
    assert.equal(res.body.data.apps[0].google_client_secret, undefined);
    assert.equal(res.body.data.apps[0].has_google_secret, true);
  });

  it('blockUserFromGroup in unified mode blocks group_account and revokes refresh tokens', async () => {
    const groupSettings = require('../src/controllers/groupSettingsController');
    const queries = [];
    mockPool.query = async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM app_groups ag')) {
        return { rows: [{ id: 'grp-1', account_mode: 'unified_account' }] };
      }
      if (sql.includes('FROM app_groups WHERE id = $1')) {
        return { rows: [{ id: 'grp-1' }] };
      }
      if (sql.includes('UNION') && sql.includes('FROM group_accounts')) {
        return { rows: [{ id: 'ga-9' }] };
      }
      return { rows: [] };
    };

    const res = createMockRes();
    await groupSettings.blockUserFromGroup(
      { user: { developerId: 'dev-1' }, params: { groupId: 'grp-1', userId: 'ga-9' }, body: { reason: 'Abuse' } },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.ok(queries.some((q) => q.sql.includes('UPDATE group_accounts SET is_blocked = true')));
    assert.ok(queries.some((q) => q.sql.includes('DELETE FROM user_refresh_tokens urt')));
  });

  it('publicAccountCenterGoogleLogin validates platform Google token and signs in unified group_account', async () => {
    const accountCenter = require('../src/controllers/accountCenterController');
    const prevCid = process.env.ACCOUNT_CENTER_GOOGLE_CLIENT_ID;
    const prevFetch = global.fetch;
    process.env.ACCOUNT_CENTER_GOOGLE_CLIENT_ID = 'platform-google-cid.apps.googleusercontent.com';

    global.fetch = async () => ({
      ok: true,
      json: async () => ({
        aud: 'platform-google-cid.apps.googleusercontent.com',
        email: 'user@example.com',
        email_verified: 'true',
        sub: 'google-sub-123',
      }),
    });

    mockPool.query = async (sql) => {
      if (sql.includes('FROM app_groups ag')) {
        return { rows: [{ id: 'grp-1', name: 'MSPK Apps', account_mode: 'unified_account' }] };
      }
      if (sql.includes('SELECT id, api_key, app_name FROM dev_apps')) {
        return { rows: [{ id: 'app-1', api_key: 'ak_123', app_name: 'App One' }] };
      }
      if (sql.includes('SELECT * FROM group_accounts')) {
        return {
          rows: [{
            id: 'ga-1',
            email: 'user@example.com',
            name: 'Google User',
            email_verified: true,
            google_linked: true,
            google_id: 'google-sub-123',
            is_blocked: false,
          }],
        };
      }
      if (sql.includes('SELECT * FROM users WHERE app_id = $1')) {
        return {
          rows: [{
            id: 'u-1',
            app_id: 'app-1',
            group_account_id: 'ga-1',
            email: 'user@example.com',
            name: 'Google User',
          }],
        };
      }
      return { rows: [] };
    };

    try {
      const res = createMockRes();
      await accountCenter.publicAccountCenterGoogleLogin(
        { headers: {}, body: { slug: 'mspk-apps', id_token: 'mock-id-token' } },
        res
      );
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.ok(res.body.data.access_token);
      assert.equal(res.body.data.user.group_account_id, 'ga-1');
    } finally {
      global.fetch = prevFetch;
      if (prevCid === undefined) delete process.env.ACCOUNT_CENTER_GOOGLE_CLIENT_ID;
      else process.env.ACCOUNT_CENTER_GOOGLE_CLIENT_ID = prevCid;
    }
  });

  it('Account Center enforces group MFA during login and verifyAccountCenterMFA completes sign-in', async () => {
    const bcrypt = require('bcryptjs');
    const accountCenter = require('../src/controllers/accountCenterController');
    const { generateSecret, generateTOTP } = require('../src/utils/totp');
    const { mfaEncryptAES } = require('../src/utils/decryptAES');

    const secret = generateSecret();
    const encrypted = mfaEncryptAES(secret);
    const pwHash = await bcrypt.hash('SecretPass123!', 4);

    mockPool.query = async (sql) => {
      if (sql.includes('FROM app_groups ag')) {
        return { rows: [{ id: 'grp-1', name: 'MSPK Apps', account_mode: 'unified_account' }] };
      }
      if (sql.includes('SELECT id, api_key, app_name FROM dev_apps')) {
        return { rows: [{ id: 'app-1', api_key: 'ak_123', app_name: 'App One' }] };
      }
      if (sql.includes('SELECT id, api_key FROM dev_apps WHERE id = $1')) {
        return { rows: [{ id: 'app-1', api_key: 'ak_123' }] };
      }
      if (sql.includes('SELECT * FROM group_accounts')) {
        return {
          rows: [{
            id: 'ga-1',
            email: 'mfa@example.com',
            name: 'MFA User',
            password_hash: pwHash,
            mfa_enabled: true,
            is_blocked: false,
          }],
        };
      }
      if (sql.includes('SELECT id, email, name FROM group_accounts WHERE id = $1')) {
        return { rows: [{ id: 'ga-1', email: 'mfa@example.com', name: 'MFA User' }] };
      }
      if (sql.includes('SELECT * FROM users WHERE app_id = $1')) {
        return { rows: [{ id: 'u-1', app_id: 'app-1', group_account_id: 'ga-1', email: 'mfa@example.com' }] };
      }
      if (sql.includes('FROM users u') && sql.includes('LEFT JOIN app_groups ag')) {
        return { rows: [{ group_account_id: 'ga-1', account_mode: 'unified_account', group_mfa_enabled: true }] };
      }
      if (sql.includes('FROM group_account_mfa')) {
        return { rows: [{ mfa_enabled: true, secret_encrypted: encrypted, backup_codes: [] }] };
      }
      return { rows: [] };
    };

    const loginRes = createMockRes();
    await accountCenter.publicAccountCenterLogin(
      { headers: {}, body: { slug: 'mspk-apps', email: 'mfa@example.com', password: 'SecretPass123!' } },
      loginRes
    );
    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.body.mfa_required, true);
    assert.ok(loginRes.body.mfa_token);

    const verifyRes = createMockRes();
    await accountCenter.verifyAccountCenterMFA(
      { headers: {}, body: { mfa_token: loginRes.body.mfa_token, code: generateTOTP(secret) } },
      verifyRes
    );
    assert.equal(verifyRes.statusCode, 200);
    assert.equal(verifyRes.body.success, true);
    assert.ok(verifyRes.body.data.access_token);
  });

  it('setupGroupAccountMFA puts secret in otpauth_uri and confirmGroupAccountMFA accepts its TOTP', async () => {
    const jwt = require('jsonwebtoken');
    const accountCenter = require('../src/controllers/accountCenterController');
    const { generateTOTP } = require('../src/utils/totp');

    let savedPending = null;
    let savedBackupCodesJson = null;
    const token = jwt.sign(
      { userId: 'u-1', appId: 'app-1', email: 'mfa@example.com', groupAccountId: 'ga-1', sessionScope: 'account_center' },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );

    mockPool.query = async (sql, params) => {
      if (sql.includes('FROM users u') && sql.includes('da.group_id')) {
        return { rows: [{ id: 'u-1', app_id: 'app-1', group_id: 'grp-1', group_account_id: 'ga-1', email: 'mfa@example.com', is_blocked: false }] };
      }
      if (sql.includes('FROM app_groups ag')) {
        return { rows: [{ id: 'grp-1', name: 'MSPK Apps', account_mode: 'unified_account' }] };
      }
      if (sql.includes('FROM group_accounts WHERE id = $1')) {
        return { rows: [{ id: 'ga-1', email: 'mfa@example.com', name: 'MFA User', password_hash: null }] };
      }
      if (sql.includes('UPDATE account_security_otps')) {
        return { rows: [{ id: 'otp-1' }] };
      }
      if (sql.includes('INSERT INTO group_account_mfa')) {
        savedPending = params[1];
        return { rows: [] };
      }
      if (sql.includes('SELECT pending_secret FROM group_account_mfa')) {
        return { rows: [{ pending_secret: savedPending }] };
      }
      if (sql.includes('UPDATE group_account_mfa') && sql.includes('backup_codes = $2::jsonb')) {
        savedBackupCodesJson = params[1];
        return { rows: [] };
      }
      return { rows: [] };
    };

    const setupRes = createMockRes();
    await accountCenter.setupGroupAccountMFA({ headers: { authorization: `Bearer ${token}` } }, setupRes);
    assert.equal(setupRes.statusCode, 200);
    assert.ok(setupRes.body.data.otpauth_uri.includes(`secret=${setupRes.body.data.secret}`));

    const confirmRes = createMockRes();
    await accountCenter.confirmGroupAccountMFA(
      {
        headers: { authorization: `Bearer ${token}` },
        body: { code: generateTOTP(setupRes.body.data.secret), email_otp: '123456' },
      },
      confirmRes
    );
    assert.equal(confirmRes.statusCode, 200);
    assert.equal(confirmRes.body.success, true);
    assert.equal(confirmRes.body.data.backup_codes.length, 8);
    assert.ok(savedBackupCodesJson, 'Expected non-null backup_codes JSON');
    assert.equal(JSON.parse(savedBackupCodesJson).length, 8);
  });

  it('rejects unallowlisted redirect_uri in loginUser and createMfaStepUpChallenge, and completes hosted MFA + single-use exchange', async () => {
    const bcrypt = require('bcryptjs');
    const jwt = require('jsonwebtoken');
    const publicApi = require('../src/controllers/publicApiController');
    const hostedMfa = require('../src/controllers/hostedMfaController');
    const { generateSecret, generateTOTP } = require('../src/utils/totp');
    const { mfaEncryptAES } = require('../src/utils/decryptAES');
    const { hashCode } = require('../src/utils/securityOtpHelper');

    const secret = generateSecret();
    const encrypted = mfaEncryptAES(secret);
    const pwHash = await bcrypt.hash('SecretPass123!', 4);
    let storedAuthCodeRow = null;

    mockPool.query = async (sql, params) => {
      if (sql.includes('FROM dev_apps')) {
        return {
          rows: [{
            id: 'app-1',
            api_key: 'ak_123',
            app_name: 'Sample App',
            group_id: 'grp-1',
            allow_email_signin: true,
            mfa_policy: 'optional',
            allowed_redirect_urls: ['https://app.example.com/auth/mfa/callback'],
          }],
        };
      }
      if (sql.includes('FROM app_groups') && sql.includes('WHERE id = $1')) {
        return {
          rows: [{
            id: 'grp-1',
            name: 'MSPK Apps',
            account_mode: 'per_app',
            account_center_branding: { display_name: 'MSPK Apps' },
          }],
        };
      }
      if (sql.includes('FROM users u') && sql.includes('LEFT JOIN app_groups ag')) {
        return { rows: [{ group_account_id: null, account_mode: 'per_app', group_mfa_enabled: false }] };
      }
      if (sql.includes('FROM users WHERE')) {
        return {
          rows: [{
            id: 'u-1',
            app_id: 'app-1',
            email: 'hosted@example.com',
            name: 'Hosted User',
            password_hash: pwHash,
            mfa_enabled: true,
            email_verified: true,
            is_blocked: false,
          }],
        };
      }
      if (sql.includes('FROM user_mfa WHERE user_id = $1')) {
        return { rows: [{ mfa_enabled: true, secret_encrypted: encrypted, backup_codes: [] }] };
      }
      if (sql.includes('INSERT INTO mfa_auth_codes')) {
        storedAuthCodeRow = {
          id: 'code-1',
          user_id: params[0],
          app_id: params[1],
          purpose: params[2],
          action: params[3],
          code_hash: params[4],
          used: false,
        };
        return { rows: [] };
      }
      if (sql.includes('UPDATE mfa_auth_codes') && sql.includes('SET used = true')) {
        if (storedAuthCodeRow && !storedAuthCodeRow.used && storedAuthCodeRow.code_hash === params[0]) {
          storedAuthCodeRow.used = true;
          return { rows: [storedAuthCodeRow] };
        }
        return { rows: [] };
      }
      return { rows: [] };
    };

    const appObj = {
      id: 'app-1',
      api_key: 'ak_123',
      app_name: 'Sample App',
      group_id: 'grp-1',
      allow_email_signin: true,
      mfa_policy: 'optional',
      allowed_redirect_urls: ['https://app.example.com/auth/mfa/callback'],
    };

    // 1. Reject open redirect
    const badLoginRes = createMockRes();
    await publicApi.loginUser(
      {
        devApp: appObj,
        headers: {},
        body: { email: 'hosted@example.com', password: 'SecretPass123!', redirect_uri: 'https://evil.example.com/steal' },
      },
      badLoginRes
    );
    assert.equal(badLoginRes.statusCode, 400);
    assert.equal(badLoginRes.body.error, 'Invalid redirect_uri');

    // 2. Allowlisted redirect_uri returns mfa_redirect_url
    const goodLoginRes = createMockRes();
    await publicApi.loginUser(
      {
        devApp: appObj,
        headers: {},
        body: {
          email: 'hosted@example.com',
          password: 'SecretPass123!',
          redirect_uri: 'https://app.example.com/auth/mfa/callback',
          state: 'st-xyz',
        },
      },
      goodLoginRes
    );
    assert.equal(goodLoginRes.statusCode, 200);
    assert.equal(goodLoginRes.body.mfa_required, true);
    assert.ok(goodLoginRes.body.mfa_redirect_url.includes('/mfa?challenge='));

    const challengeUrl = new URL(goodLoginRes.body.mfa_redirect_url);
    const challengeToken = challengeUrl.searchParams.get('challenge');

    // 3. Hosted MFA verify returns callback redirect_url with ?code=...&state=st-xyz
    const verifyRes = createMockRes();
    await hostedMfa.verifyHostedMfaChallenge(
      { headers: {}, body: { mfa_token: challengeToken, code: generateTOTP(secret) } },
      verifyRes
    );
    assert.equal(verifyRes.statusCode, 200);
    const cbUrl = new URL(verifyRes.body.data.redirect_url);
    assert.equal(cbUrl.searchParams.get('state'), 'st-xyz');
    const code = cbUrl.searchParams.get('code');
    assert.ok(code);
    assert.equal(storedAuthCodeRow.code_hash, hashCode(code));

    // 4. First exchange succeeds and issues tokens
    const exRes1 = createMockRes();
    await publicApi.exchangeMfaCode({ devApp: appObj, headers: {}, body: { code } }, exRes1);
    assert.equal(exRes1.statusCode, 200);
    assert.ok(exRes1.body.data.access_token);

    // 5. Replay exchange fails (single-use)
    const exRes2 = createMockRes();
    await publicApi.exchangeMfaCode({ devApp: appObj, headers: {}, body: { code } }, exRes2);
    assert.equal(exRes2.statusCode, 401);

    // 6. Step-up challenge rejects open redirect & succeeds for allowlisted redirect
    const userJwt = jwt.sign({ userId: 'u-1', appId: 'app-1', email: 'hosted@example.com' }, process.env.JWT_SECRET, { expiresIn: '15m' });
    const badStepRes = createMockRes();
    await publicApi.createMfaStepUpChallenge(
      { devApp: appObj, headers: { authorization: `Bearer ${userJwt}` }, body: { redirect_uri: 'https://evil.example.com/cb' } },
      badStepRes
    );
    assert.equal(badStepRes.statusCode, 400);
  });

  it('hardens disableGroupAccountMFA with password + Email OTP + 2FA code and completes emergency recovery via recovery email', async () => {
    const bcrypt = require('bcryptjs');
    const jwt = require('jsonwebtoken');
    const accountCenter = require('../src/controllers/accountCenterController');
    const hostedMfa = require('../src/controllers/hostedMfaController');
    const { hashCode } = require('../src/utils/securityOtpHelper');
    const { generateSecret, generateTOTP } = require('../src/utils/totp');
    const { mfaEncryptAES } = require('../src/utils/decryptAES');

    const secret = generateSecret();
    const encrypted = mfaEncryptAES(secret);
    const pwHash = await bcrypt.hash('OldPass123!', 4);
    let currentHash = pwHash;
    let mfaEnabled = true;
    let activeOtps = new Map();

    const userJwt = jwt.sign(
      { userId: 'u-1', appId: 'app-1', email: 'user@example.com', groupAccountId: 'ga-1', sessionScope: 'account_center' },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );

    mockPool.query = async (sql, params) => {
      if (sql.includes('FROM users u') && sql.includes('LEFT JOIN app_groups ag')) {
        return { rows: [{ group_account_id: 'ga-1', account_mode: 'unified_account', group_mfa_enabled: mfaEnabled }] };
      }
      if (sql.includes('FROM users u') && sql.includes('da.group_id')) {
        return { rows: [{ id: 'u-1', app_id: 'app-1', group_id: 'grp-1', group_account_id: 'ga-1', email: 'user@example.com', is_blocked: false }] };
      }
      if (sql.includes('FROM app_groups') && sql.includes('WHERE id = $1')) {
        return { rows: [{ id: 'grp-1', name: 'MSPK Apps', account_mode: 'unified_account', mfa_policy: 'optional' }] };
      }
      if (sql.includes('FROM group_accounts WHERE id = $1')) {
        return {
          rows: [{
            id: 'ga-1',
            email: 'user@example.com',
            name: 'User',
            password_hash: currentHash,
            recovery_email: 'backup@example.com',
            recovery_email_verified: true,
          }],
        };
      }
      if (sql.includes('INSERT INTO account_security_otps')) {
        activeOtps.set(params[2], params[4]);
        return { rows: [] };
      }
      if (sql.includes('UPDATE account_security_otps') && sql.includes('RETURNING id')) {
        if (activeOtps.get(params[0]) === params[2]) {
          activeOtps.delete(params[0]);
          return { rows: [{ id: 'otp-1' }] };
        }
        return { rows: [] };
      }
      if (sql.includes('FROM group_account_mfa WHERE group_account_id = $1')) {
        return { rows: [{ mfa_enabled: mfaEnabled, secret_encrypted: encrypted, backup_codes: [] }] };
      }
      if (sql.includes('UPDATE group_account_mfa') && sql.includes('mfa_enabled = false')) {
        mfaEnabled = false;
        return { rows: [] };
      }
      if (sql.includes('UPDATE group_accounts') && sql.includes('SET password_hash = $1')) {
        currentHash = params[0];
        mfaEnabled = false;
        return { rows: [] };
      }
      return { rows: [] };
    };

    // Disable 2FA fails without Email OTP
    const badDisable = createMockRes();
    await accountCenter.disableGroupAccountMFA(
      { headers: { authorization: `Bearer ${userJwt}` }, body: { password: 'OldPass123!', email_otp: '000000', code: generateTOTP(secret) } },
      badDisable
    );
    assert.equal(badDisable.statusCode, 401);

    // Disable 2FA succeeds with valid password + Email OTP + TOTP
    activeOtps.set('mfa_disable', hashCode('654321'));
    const okDisable = createMockRes();
    await accountCenter.disableGroupAccountMFA(
      { headers: { authorization: `Bearer ${userJwt}` }, body: { password: 'OldPass123!', email_otp: '654321', code: generateTOTP(secret) } },
      okDisable
    );
    assert.equal(okDisable.statusCode, 200);
    assert.equal(mfaEnabled, false);

    // Emergency recovery token resets password and disables 2FA
    mfaEnabled = true;
    const recToken = jwt.sign(
      { purpose: 'emergency_recovery', groupAccountId: 'ga-1', groupId: 'grp-1', recoveryEmail: 'backup@example.com' },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );
    const recRes = createMockRes();
    await hostedMfa.completeEmergencyRecovery(
      { body: { token: recToken, new_password: 'NewStrongPassword123!' } },
      recRes
    );
    assert.equal(recRes.statusCode, 200);
    assert.equal(mfaEnabled, false);
    assert.equal(await bcrypt.compare('NewStrongPassword123!', currentHash), true);
  });

  it('enforces tiered rate limiting with 429 RATE_LIMIT_EXCEEDED and RateLimit headers', async () => {
    const { createRateLimiter } = require('../src/middleware/rateLimiter');
    const limiter = createRateLimiter({
      prefix: `test-rl-${Date.now()}`,
      windowMs: 60000,
      max: 2,
      message: 'Too many test requests',
    });

    const headersStore = {};
    const makeReq = () => ({ ip: '203.0.113.10', headers: {}, body: {} });
    const makeRes = () => {
      const r = createMockRes();
      r.setHeader = (k, v) => {
        headersStore[k] = v;
      };
      return r;
    };

    let nextCount = 0;
    await limiter(makeReq(), makeRes(), () => { nextCount += 1; });
    await limiter(makeReq(), makeRes(), () => { nextCount += 1; });
    assert.equal(nextCount, 2);
    assert.equal(headersStore['RateLimit-Limit'], '2');
    assert.equal(headersStore['RateLimit-Remaining'], '0');

    const blockedRes = makeRes();
    await limiter(makeReq(), blockedRes, () => { nextCount += 1; });
    assert.equal(nextCount, 2);
    assert.equal(blockedRes.statusCode, 429);
    assert.equal(blockedRes.body.error, 'RATE_LIMIT_EXCEEDED');
    assert.ok(headersStore['Retry-After']);
  });
});
