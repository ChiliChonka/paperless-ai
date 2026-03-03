// models/database.js
// Shared PostgreSQL connection pool for all database operations.
// All instances connect to the same PostgreSQL server, enabling true
// horizontal scaling in Kubernetes without file-lock conflicts.

const { Pool } = require('pg');

let pool = null;

function getPool() {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error(
        'DATABASE_URL environment variable is required. ' +
        'Example: postgresql://user:password@postgres:5432/paperlessai'
      );
    }

    pool = new Pool({
      connectionString,
      max: parseInt(process.env.DB_POOL_MAX || '10', 10),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      ssl: process.env.DATABASE_SSL === 'true'
        ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
        : false,
    });

    pool.on('error', (err) => {
      console.error('[DB] Unexpected error on idle client:', err.message);
    });
  }
  return pool;
}

// Initialize all required tables. Safe to call multiple times (IF NOT EXISTS).
async function initializeTables() {
  const client = await getPool().connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_configuration (
        key   VARCHAR(512) PRIMARY KEY,
        value TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS processed_documents (
        id          SERIAL PRIMARY KEY,
        document_id INTEGER UNIQUE NOT NULL,
        title       TEXT,
        processed_at TIMESTAMPTZ DEFAULT NOW(),
        last_updated TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS openai_metrics (
        id               SERIAL PRIMARY KEY,
        document_id      INTEGER NOT NULL,
        prompt_tokens    INTEGER,
        completion_tokens INTEGER,
        total_tokens     INTEGER,
        created_at       TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS history_documents (
        id           SERIAL PRIMARY KEY,
        document_id  INTEGER NOT NULL,
        tags         TEXT,
        title        TEXT,
        correspondent TEXT,
        created_at   TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS original_documents (
        id           SERIAL PRIMARY KEY,
        document_id  INTEGER NOT NULL,
        title        TEXT,
        tags         TEXT,
        correspondent TEXT,
        created_at   TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id         SERIAL PRIMARY KEY,
        username   TEXT NOT NULL,
        password   TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS processing_status (
        id          SERIAL PRIMARY KEY,
        document_id INTEGER UNIQUE NOT NULL,
        title       TEXT,
        start_time  TIMESTAMPTZ DEFAULT NOW(),
        status      TEXT
      );
    `);

    console.log('[DB] All tables initialized successfully');
  } finally {
    client.release();
  }
}

// Run a parameterized query and return the result.
async function query(text, params) {
  return getPool().query(text, params);
}

// Acquire a client for manual transaction control.
async function getClient() {
  return getPool().connect();
}

module.exports = { query, getClient, initializeTables, getPool };
