# Developer Password Encryption Migration Plan

## Why `passwordEncryptAES` Cannot Be Changed In-Place

In `developerWeb/Backend/src/controllers/authController.js`, developer passwords are transformed deterministically with `passwordEncryptAES(password)` (AES-256-CBC using a fixed `AES_SECRET_KEY_PASSWORD` and `AES_IV_PASSWORD`) **before** being hashed with `bcrypt.hash(...)` or verified with `bcrypt.compare(...)`.

Because `bcrypt` hashes are one-way and were computed over the deterministic `passwordEncryptAES(password)` output:
- Switching `passwordEncryptAES` to a random IV or removing the AES step immediately would cause `bcrypt.compare(newCiphertext, storedBcryptHash)` to fail for **every existing developer account**.
- Existing `bcrypt` hashes cannot be converted offline because the plaintext password is never stored.

---

## Safe Phased Migration Plan

### Phase 1: Add Schema Version Tracking (Manual SQL Migration)
Add a `password_version` column (default `1`) to `developers`:
- `1` = legacy `bcrypt(passwordEncryptAES(plain))`
- `2` = standard `bcrypt(plain)` (or `argon2id(plain)`) without static-IV AES pre-encryption

### Phase 2: Dual-Verification & Lazy Re-Hash on Login
1. On **new registrations**, **password resets**, and **password changes**:
   - Hash the trimmed plaintext password directly with `bcrypt.hash(plain, 12)` and set `password_version = 2`.
2. On **login** (`developerWeb/Backend/src/controllers/authController.js`):
   - If `developer.password_version === 2`: verify `bcrypt.compare(plain, developer.password_hash)`.
   - If `developer.password_version === 1`: verify `bcrypt.compare(passwordEncryptAES(plain), developer.password_hash)`.
   - When a `version === 1` login succeeds, immediately compute `newHash = await bcrypt.hash(plain, 12)` and update `password_hash = newHash, password_version = 2` in the same login flow.

### Phase 3: Deprecate Legacy Verification
1. Monitor `SELECT COUNT(*) FROM developers WHERE password_version = 1;` until active accounts have rotated (or force password reset for remaining dormant `version = 1` accounts after a deprecation window).
2. Remove `passwordEncryptAES` / `passwordDecryptAES` and `AES_IV_PASSWORD` once `version = 1` count reaches zero (or all remaining `version = 1` accounts require password reset).
