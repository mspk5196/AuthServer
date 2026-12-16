const crypto = require('crypto');

const MFA_V1_PREFIX = 'v1:';

function getPasswordKey() {
  const keyHex = process.env.AES_SECRET_KEY_PASSWORD;
  if (!keyHex) {
    throw new Error('AES_SECRET_KEY_PASSWORD environment variable is required');
  }
  const key = Buffer.from(keyHex, 'hex');
  if (key.length !== 32) {
    throw new Error('AES_SECRET_KEY_PASSWORD must be 64 hex characters (32 bytes)');
  }
  return key;
}

function getPasswordIv() {
  const ivHex = process.env.AES_IV_PASSWORD;
  if (!ivHex) {
    throw new Error('AES_IV_PASSWORD environment variable is required');
  }
  const iv = Buffer.from(ivHex, 'hex');
  if (iv.length !== 16) {
    throw new Error('AES_IV_PASSWORD must be 32 hex characters (16 bytes)');
  }
  return iv;
}

function passwordEncryptAES(plain) {
  const cipher = crypto.createCipheriv('aes-256-cbc', getPasswordKey(), getPasswordIv());
  let enc = cipher.update(plain, 'utf8', 'base64');
  enc += cipher.final('base64');
  return enc;
}

function passwordDecryptAES(encrypted) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', getPasswordKey(), getPasswordIv());
  let dec = decipher.update(encrypted, 'base64', 'utf8');
  dec += decipher.final('utf8');
  return dec;
}

/**
 * Encrypts an MFA TOTP secret using AES-256-CBC with a fresh random 16-byte IV.
 * Output format: "v1:<ivHex>:<cipherBase64>"
 */
function mfaEncryptAES(plain) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', getPasswordKey(), iv);
  let enc = cipher.update(plain, 'utf8', 'base64');
  enc += cipher.final('base64');
  return `${MFA_V1_PREFIX}${iv.toString('hex')}:${enc}`;
}

/**
 * Decrypts an MFA TOTP secret.
 * Supports "v1:<ivHex>:<cipherBase64>" and legacy fixed-IV base64 payloads.
 */
function mfaDecryptAES(encrypted) {
  if (typeof encrypted === 'string' && encrypted.startsWith(MFA_V1_PREFIX)) {
    const parts = encrypted.split(':');
    if (parts.length !== 3 || !parts[1] || !parts[2]) {
      throw new Error('Invalid v1 MFA secret payload');
    }
    const iv = Buffer.from(parts[1], 'hex');
    if (iv.length !== 16) {
      throw new Error('Invalid IV length in v1 MFA secret payload');
    }
    const decipher = crypto.createDecipheriv('aes-256-cbc', getPasswordKey(), iv);
    let dec = decipher.update(parts[2], 'base64', 'utf8');
    dec += decipher.final('utf8');
    return dec;
  }
  return passwordDecryptAES(encrypted);
}

module.exports = {
  passwordEncryptAES,
  passwordDecryptAES,
  mfaEncryptAES,
  mfaDecryptAES
};
