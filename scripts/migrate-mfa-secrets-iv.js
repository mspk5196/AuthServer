#!/usr/bin/env node
/**
 * Manual Migration: Re-encrypt existing MFA secrets with per-secret random IVs.
 *
 * Migrates `secret_encrypted` and `pending_secret` columns in:
 *   - dev_mfa_settings (keyed by developer_id)
 *   - user_mfa_settings (keyed by user_id)
 *
 * Usage:
 *   node scripts/migrate-mfa-secrets-iv.js --dry-run
 *   node scripts/migrate-mfa-secrets-iv.js
 */

const path = require('path');

function loadModule(name) {
  try {
    return require(name);
  } catch {
    return require(path.resolve(__dirname, '../Cpanel/auth-server/node_modules', name));
  }
}

const dotenv = loadModule('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../Cpanel/auth-server/.env.local') });
dotenv.config({ path: path.resolve(__dirname, '../Cpanel/auth-server/.env') });
dotenv.config();

const { Pool } = loadModule('pg');
const {
  passwordDecryptAES,
  mfaEncryptAES,
} = require('../Cpanel/auth-server/src/utils/decryptAES');

const isDryRun = process.argv.includes('--dry-run');

function needsMigration(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('v1:');
}

async function migrateTable(client, { table, idColumn }) {
  const res = await client.query(
    `SELECT ${idColumn}, secret_encrypted, pending_secret FROM ${table}`
  );

  let migratedCount = 0;
  let skippedCount = 0;

  for (const row of res.rows) {
    const updates = {};

    if (needsMigration(row.secret_encrypted)) {
      const plain = passwordDecryptAES(row.secret_encrypted);
      updates.secret_encrypted = mfaEncryptAES(plain);
    }

    if (needsMigration(row.pending_secret)) {
      const plain = passwordDecryptAES(row.pending_secret);
      updates.pending_secret = mfaEncryptAES(plain);
    }

    const keys = Object.keys(updates);
    if (keys.length === 0) {
      skippedCount++;
      continue;
    }

    if (!isDryRun) {
      const setClauses = keys.map((col, idx) => `${col} = $${idx + 1}`);
      const values = keys.map((col) => updates[col]);
      values.push(row[idColumn]);

      await client.query(
        `UPDATE ${table} SET ${setClauses.join(', ')}, updated_at = NOW() WHERE ${idColumn} = $${values.length}`,
        values
      );
    }

    migratedCount++;
  }

  return { total: res.rows.length, migratedCount, skippedCount };
}

async function main() {
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 5432,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
  });

  const client = await pool.connect();
  try {
    console.log(`Starting MFA secret random-IV migration${isDryRun ? ' (DRY RUN)' : ''}...`);
    await client.query('BEGIN');

    const devStats = await migrateTable(client, {
      table: 'dev_mfa_settings',
      idColumn: 'developer_id',
    });
    const userStats = await migrateTable(client, {
      table: 'user_mfa_settings',
      idColumn: 'user_id',
    });

    if (isDryRun) {
      await client.query('ROLLBACK');
    } else {
      await client.query('COMMIT');
    }

    console.log('dev_mfa_settings:', devStats);
    console.log('user_mfa_settings:', userStats);
    console.log('Migration complete.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration failed:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main();
}

module.exports = { migrateTable, needsMigration };
