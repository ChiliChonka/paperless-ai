// models/configModel.js
// Stores and retrieves application configuration in PostgreSQL.
// This allows all instances in a Kubernetes cluster to share the same
// configuration without relying on a local .env file per pod.
//
// Priority order (highest → lowest):
//   1. Environment variables (K8s Secrets / ConfigMaps)
//   2. Values stored in the app_configuration table
//
// The setup wizard writes to this table. On startup, values are loaded
// from the table and injected into process.env for all modules to use.

const db = require('./database');

const CONFIG_FIELDS = [
  'PAPERLESS_API_URL',
  'PAPERLESS_API_TOKEN',
  'AI_PROVIDER',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'OLLAMA_API_URL',
  'OLLAMA_MODEL',
  'CUSTOM_BASE_URL',
  'CUSTOM_API_KEY',
  'CUSTOM_MODEL',
  'AZURE_API_KEY',
  'AZURE_ENDPOINT',
  'AZURE_DEPLOYMENT_NAME',
  'AZURE_API_VERSION',
  'SCAN_INTERVAL',
  'SYSTEM_PROMPT',
  'PROCESS_PREDEFINED_DOCUMENTS',
  'TAGS',
  'ADD_AI_PROCESSED_TAG',
  'AI_PROCESSED_TAG_NAME',
  'USE_PROMPT_TAGS',
  'PROMPT_TAGS',
  'USE_EXISTING_DATA',
  'DISABLE_AUTOMATIC_PROCESSING',
  'TOKEN_LIMIT',
  'RESPONSE_TOKENS',
  'ACTIVATE_TAGGING',
  'ACTIVATE_TITLE',
  'ACTIVATE_CORRESPONDENTS',
  'ACTIVATE_DOCUMENT_TYPE',
  'ACTIVATE_CUSTOM_FIELDS',
  'RESTRICT_TO_EXISTING_TAGS',
  'RESTRICT_TO_EXISTING_CORRESPONDENTS',
  'RESTRICT_TO_EXISTING_DOCUMENT_TYPES',
  'CUSTOM_FIELDS',
  'API_KEY',
  'EXTERNAL_API_ENABLED',
  'EXTERNAL_API_URL',
  'EXTERNAL_API_METHOD',
  'EXTERNAL_API_HEADERS',
  'EXTERNAL_API_BODY',
  'EXTERNAL_API_TIMEOUT',
  'EXTERNAL_API_TRANSFORM',
];

module.exports = {
  CONFIG_FIELDS,

  // Persist a single key/value pair.
  async set(key, value) {
    await db.query(
      `INSERT INTO app_configuration (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, String(value)]
    );
  },

  // Retrieve a single value by key.
  async get(key) {
    const result = await db.query(
      'SELECT value FROM app_configuration WHERE key = $1',
      [key]
    );
    return result.rows[0]?.value ?? null;
  },

  // Retrieve all stored key/value pairs as a plain object.
  async getAll() {
    const result = await db.query('SELECT key, value FROM app_configuration');
    return result.rows.reduce((acc, row) => {
      acc[row.key] = row.value;
      return acc;
    }, {});
  },

  // Persist an entire config object at once (from the setup wizard).
  async saveAll(configObj) {
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      for (const [key, value] of Object.entries(configObj)) {
        if (value !== undefined && value !== null) {
          await client.query(
            `INSERT INTO app_configuration (key, value, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [key, String(value)]
          );
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  // Load all stored values into process.env, but only for keys that are NOT
  // already set (env vars from K8s Secrets/ConfigMaps take precedence).
  async loadIntoProcessEnv() {
    try {
      const stored = await this.getAll();
      let loaded = 0;
      for (const [key, value] of Object.entries(stored)) {
        if (!process.env[key] && value) {
          process.env[key] = value;
          loaded++;
        }
      }
      console.log(`[CONFIG] Loaded ${loaded} configuration value(s) from database into process.env`);
      return stored;
    } catch (err) {
      console.error('[CONFIG] Failed to load config from database:', err.message);
      return {};
    }
  },

  // Returns true if the minimum required config is present (either via env or DB).
  async isMinimallyConfigured() {
    const url = process.env.PAPERLESS_API_URL || await this.get('PAPERLESS_API_URL');
    return Boolean(url);
  },
};
