// services/setupService.js
// Handles first-time setup and ongoing configuration validation.
//
// Configuration is stored in the PostgreSQL app_configuration table
// (via configModel) so that every pod in a Kubernetes cluster reads
// and writes the same data. There is no local .env file dependency.
//
// Setup flow:
//   1. On startup, configModel.loadIntoProcessEnv() hydrates process.env
//      from the DB (env vars from K8s Secrets/ConfigMaps win).
//   2. isConfigured() checks whether PAPERLESS_API_URL is present and
//      the Paperless API responds correctly.
//   3. The setup wizard calls saveConfig() which validates, writes to DB,
//      and sets process.env for the current process.

const axios = require('axios');
const { OpenAI } = require('openai');
const AzureOpenAI = require('openai').AzureOpenAI;
const configModel = require('../models/configModel');

class SetupService {
  constructor() {
    // null = not yet determined; true/false = cached result
    this._configured = null;
  }

  // ─── Configuration persistence ───────────────────────────────────────────────

  async loadConfig() {
    try {
      return await configModel.getAll();
    } catch (error) {
      console.error('[SETUP] Error loading config from DB:', error.message);
      return null;
    }
  }

  async saveConfig(cfg) {
    // Validate before persisting
    await this.validateConfig(cfg);

    // Write to PostgreSQL (shared across all instances)
    await configModel.saveAll(cfg);

    // Also inject into current process.env so the running instance
    // picks up the new config without a restart (for single-instance dev).
    for (const [key, value] of Object.entries(cfg)) {
      if (value !== undefined && value !== null) {
        process.env[key] = String(value);
      }
    }

    // Invalidate the cached configuration status
    this._configured = null;
    console.log('[SETUP] Configuration saved successfully');
  }

  // ─── Validation helpers ─────────────────────────────────────────────────────

  async validatePaperlessConfig(url, token) {
    try {
      const baseUrl = url.replace(/\/api\/?$/, '');
      const response = await axios.get(`${baseUrl}/api/documents/`, {
        headers: { Authorization: `Token ${token}` },
        timeout: 10000,
      });
      return response.status === 200;
    } catch (error) {
      console.error('[SETUP] Paperless validation error:', error.message);
      return false;
    }
  }

  async validateApiPermissions(url, token) {
    const baseUrl = url.replace(/\/api\/?$/, '');
    const endpoints = ['correspondents', 'tags', 'documents', 'document_types', 'custom_fields', 'users'];
    for (const endpoint of endpoints) {
      try {
        const response = await axios.get(`${baseUrl}/api/${endpoint}/`, {
          headers: { Authorization: `Token ${token}` },
          timeout: 10000,
        });
        if (response.status !== 200) {
          return { success: false, message: `Permission denied for /api/${endpoint}/` };
        }
      } catch (error) {
        return { success: false, message: `API permission check failed for /api/${endpoint}/: ${error.message}` };
      }
    }
    return { success: true, message: 'API permissions validated successfully' };
  }

  async validateOpenAIConfig(apiKey) {
    try {
      const openai = new OpenAI({ apiKey });
      const response = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Test' }],
      });
      return !!(response.choices && response.choices.length > 0);
    } catch (error) {
      console.error('[SETUP] OpenAI validation error:', error.message);
      return false;
    }
  }

  async validateCustomConfig(url, apiKey, model) {
    try {
      const openai = new OpenAI({ apiKey, baseURL: url });
      const completion = await openai.chat.completions.create({
        messages: [{ role: 'user', content: 'Test' }],
        model,
      });
      return !!(completion.choices && completion.choices.length > 0);
    } catch (error) {
      console.error('[SETUP] Custom AI validation error:', error.message);
      return false;
    }
  }

  async validateOllamaConfig(url, model) {
    try {
      const response = await axios.post(`${url}/api/generate`, {
        model: model || 'llama3.2',
        prompt: 'Test',
        stream: false,
      }, { timeout: 15000 });
      return !!(response.data && response.data.response);
    } catch (error) {
      console.error('[SETUP] Ollama validation error:', error.message);
      return false;
    }
  }

  async validateAzureConfig(apiKey, endpoint, deploymentName, apiVersion) {
    try {
      const openai = new AzureOpenAI({ apiKey, endpoint, deploymentName, apiVersion });
      const response = await openai.chat.completions.create({
        model: deploymentName,
        messages: [{ role: 'user', content: 'Test' }],
      });
      return !!(response.choices && response.choices.length > 0);
    } catch (error) {
      console.error('[SETUP] Azure validation error:', error.message);
      return false;
    }
  }

  async validateConfig(cfg) {
    const paperlessUrl = (cfg.PAPERLESS_API_URL || '').replace(/\/api\/?$/, '');
    const paperlessValid = await this.validatePaperlessConfig(paperlessUrl, cfg.PAPERLESS_API_TOKEN);
    if (!paperlessValid) throw new Error('Invalid Paperless configuration');

    const provider = (cfg.AI_PROVIDER || 'openai').toLowerCase();
    if (provider === 'openai') {
      if (!(await this.validateOpenAIConfig(cfg.OPENAI_API_KEY))) throw new Error('Invalid OpenAI configuration');
    } else if (provider === 'ollama') {
      if (!(await this.validateOllamaConfig(cfg.OLLAMA_API_URL || 'http://localhost:11434', cfg.OLLAMA_MODEL))) throw new Error('Invalid Ollama configuration');
    } else if (provider === 'custom') {
      if (!(await this.validateCustomConfig(cfg.CUSTOM_BASE_URL, cfg.CUSTOM_API_KEY, cfg.CUSTOM_MODEL))) throw new Error('Invalid Custom AI configuration');
    } else if (provider === 'azure') {
      if (!(await this.validateAzureConfig(cfg.AZURE_API_KEY, cfg.AZURE_ENDPOINT, cfg.AZURE_DEPLOYMENT_NAME, cfg.AZURE_API_VERSION))) throw new Error('Invalid Azure configuration');
    }
    return true;
  }

  // ─── Configuration status ───────────────────────────────────────────────────

  // Returns true when the application is fully configured and the Paperless
  // API is reachable. The result is cached per process lifetime (reset by
  // saveConfig). This prevents hammering the DB / API on every request.
  async isConfigured() {
    if (this._configured === true) return true;
    if (this._configured === false) return false;

    try {
      // First: is the minimum config present?
      const url = process.env.PAPERLESS_API_URL;
      if (!url) {
        this._configured = false;
        return false;
      }

      const token = process.env.PAPERLESS_API_TOKEN;
      if (!token) {
        this._configured = false;
        return false;
      }

      // Second: can we reach Paperless?
      const reachable = await this.validatePaperlessConfig(url, token);
      this._configured = reachable;
      return reachable;
    } catch (error) {
      console.error('[SETUP] isConfigured check failed:', error.message);
      this._configured = false;
      return false;
    }
  }

  // Resets the cached flag (useful after saveConfig or in tests).
  resetConfiguredCache() {
    this._configured = null;
  }
}

module.exports = new SetupService();
