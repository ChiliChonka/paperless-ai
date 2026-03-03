// config/config.js
// Central configuration module.
//
// Configuration is read exclusively from process.env. Values arrive there via:
//   1. Kubernetes Secrets / ConfigMaps (primary – set before the container starts)
//   2. The configModel.loadIntoProcessEnv() call in server.js startup
//      (loads values that were saved by the setup wizard into PostgreSQL)
//
// No local .env file is read here. This makes every instance stateless w.r.t.
// configuration and fully compatible with horizontal scaling in Kubernetes.

// Helper: normalise "true/yes/1" → 'yes', everything else → 'no'
const parseEnvBoolean = (value, defaultValue = 'yes') => {
  if (!value) return defaultValue;
  const lower = value.toLowerCase();
  return lower === 'true' || lower === '1' || lower === 'yes' ? 'yes' : 'no';
};

const limitFunctions = {
  activateTagging:      parseEnvBoolean(process.env.ACTIVATE_TAGGING,       'yes'),
  activateCorrespondents: parseEnvBoolean(process.env.ACTIVATE_CORRESPONDENTS, 'yes'),
  activateDocumentType: parseEnvBoolean(process.env.ACTIVATE_DOCUMENT_TYPE,  'yes'),
  activateTitle:        parseEnvBoolean(process.env.ACTIVATE_TITLE,          'yes'),
  activateCustomFields: parseEnvBoolean(process.env.ACTIVATE_CUSTOM_FIELDS,  'yes'),
};

const aiRestrictions = {
  restrictToExistingTags:           parseEnvBoolean(process.env.RESTRICT_TO_EXISTING_TAGS,            'no'),
  restrictToExistingCorrespondents: parseEnvBoolean(process.env.RESTRICT_TO_EXISTING_CORRESPONDENTS,  'no'),
  restrictToExistingDocumentTypes:  parseEnvBoolean(process.env.RESTRICT_TO_EXISTING_DOCUMENT_TYPES,  'no'),
};

const externalApiConfig = {
  enabled:               parseEnvBoolean(process.env.EXTERNAL_API_ENABLED, 'no'),
  url:                   process.env.EXTERNAL_API_URL     || '',
  method:                process.env.EXTERNAL_API_METHOD  || 'GET',
  headers:               process.env.EXTERNAL_API_HEADERS || '{}',
  body:                  process.env.EXTERNAL_API_BODY    || '{}',
  timeout:               parseInt(process.env.EXTERNAL_API_TIMEOUT || '5000', 10),
  transformationTemplate: process.env.EXTERNAL_API_TRANSFORM || '',
};

// Build a live config object. Because module caches are per-process we return
// a plain object; services that need a fresh read call config.reload().
const config = {
  PAPERLESS_AI_VERSION: '3.1.0',

  // Runtime helpers – updated by reload()
  get disableAutomaticProcessing() { return process.env.DISABLE_AUTOMATIC_PROCESSING || 'no'; },
  get predefinedMode()             { return process.env.PROCESS_PREDEFINED_DOCUMENTS; },
  get tokenLimit()                 { return process.env.TOKEN_LIMIT    || 128000; },
  get responseTokens()             { return process.env.RESPONSE_TOKENS || 1000; },
  get addAIProcessedTag()          { return process.env.ADD_AI_PROCESSED_TAG  || 'no'; },
  get addAIProcessedTags()         { return process.env.AI_PROCESSED_TAG_NAME || 'ai-processed'; },
  get aiProvider()                 { return process.env.AI_PROVIDER           || 'openai'; },
  get scanInterval()               { return process.env.SCAN_INTERVAL         || '*/30 * * * *'; },
  get useExistingData()            { return process.env.USE_EXISTING_DATA     || 'no'; },
  get customFields()               { return process.env.CUSTOM_FIELDS         || ''; },

  // AI restrictions (read live so changes take effect after config reload)
  get restrictToExistingTags()           { return parseEnvBoolean(process.env.RESTRICT_TO_EXISTING_TAGS,            'no'); },
  get restrictToExistingCorrespondents() { return parseEnvBoolean(process.env.RESTRICT_TO_EXISTING_CORRESPONDENTS,  'no'); },
  get restrictToExistingDocumentTypes()  { return parseEnvBoolean(process.env.RESTRICT_TO_EXISTING_DOCUMENT_TYPES,  'no'); },

  // Nested sub-objects
  get paperless() {
    return {
      apiUrl:   process.env.PAPERLESS_API_URL,
      apiToken: process.env.PAPERLESS_API_TOKEN,
    };
  },
  get openai()  { return { apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL }; },
  get ollama()  { return { apiUrl: process.env.OLLAMA_API_URL  || 'http://localhost:11434', model: process.env.OLLAMA_MODEL  || 'llama3.2' }; },
  get custom()  { return { apiUrl: process.env.CUSTOM_BASE_URL  || '', apiKey: process.env.CUSTOM_API_KEY || '', model: process.env.CUSTOM_MODEL || '' }; },
  get azure()   {
    return {
      apiKey:         process.env.AZURE_API_KEY          || '',
      endpoint:       process.env.AZURE_ENDPOINT         || '',
      deploymentName: process.env.AZURE_DEPLOYMENT_NAME  || '',
      apiVersion:     process.env.AZURE_API_VERSION      || '2023-05-15',
    };
  },

  get limitFunctions() {
    return {
      activateTagging:        parseEnvBoolean(process.env.ACTIVATE_TAGGING,        'yes'),
      activateCorrespondents: parseEnvBoolean(process.env.ACTIVATE_CORRESPONDENTS, 'yes'),
      activateDocumentType:   parseEnvBoolean(process.env.ACTIVATE_DOCUMENT_TYPE,  'yes'),
      activateTitle:          parseEnvBoolean(process.env.ACTIVATE_TITLE,          'yes'),
      activateCustomFields:   parseEnvBoolean(process.env.ACTIVATE_CUSTOM_FIELDS,  'yes'),
    };
  },

  get externalApiConfig() {
    return {
      enabled:               parseEnvBoolean(process.env.EXTERNAL_API_ENABLED, 'no'),
      url:                   process.env.EXTERNAL_API_URL     || '',
      method:                process.env.EXTERNAL_API_METHOD  || 'GET',
      headers:               process.env.EXTERNAL_API_HEADERS || '{}',
      body:                  process.env.EXTERNAL_API_BODY    || '{}',
      timeout:               parseInt(process.env.EXTERNAL_API_TIMEOUT || '5000', 10),
      transformationTemplate: process.env.EXTERNAL_API_TRANSFORM || '',
    };
  },

  // Prompts
  get specialPromptPreDefinedTags() {
    return `You are a document analysis AI. You will analyze the document.
  You take the main information to associate tags with the document.
  You will also find the correspondent of the document (Sender not receiver). Also you find a meaningful and short title for the document.
  You are given a list of tags: ${process.env.PROMPT_TAGS}
  Only use the tags from the list and try to find the best fitting tags.
  You do not ask for additional information, you only use the information given in the document.

  Return the result EXCLUSIVELY as a JSON object. The Tags and Title MUST be in the language that is used in the document.:
  {
    "title": "xxxxx",
    "correspondent": "xxxxxxxx",
    "tags": ["Tag1", "Tag2", "Tag3", "Tag4"],
    "document_date": "YYYY-MM-DD",
    "language": "en/de/es/..."
  }`;
  },

  mustHavePrompt: `  Return the result EXCLUSIVELY as a JSON object. The Tags, Title and Document_Type MUST be in the language that is used in the document.:
  IMPORTANT: The custom_fields are optional and can be left out if not needed, only try to fill out the values if you find a matching information in the document.
  Do not change the value of field_name, only fill out the values. If the field is about money only add the number without currency and always use a . for decimal places.
  {
    "title": "xxxxx",
    "correspondent": "xxxxxxxx",
    "tags": ["Tag1", "Tag2", "Tag3", "Tag4"],
    "document_type": "Invoice/Contract/...",
    "document_date": "YYYY-MM-DD",
    "language": "en/de/es/...",
    %CUSTOMFIELDS%
  }`,
};

module.exports = config;
