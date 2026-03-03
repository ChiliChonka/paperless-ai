// server.js
// Main entry point for Paperless-AI.
//
// Kubernetes-ready changes vs. previous version:
//  • No local .env file dependency – config comes from env vars (K8s Secrets /
//    ConfigMaps) or from the PostgreSQL app_configuration table.
//  • SQLite replaced by PostgreSQL (shared across all pods).
//  • In-memory runningTask flag replaced by a Redis distributed lock so that
//    exactly ONE pod runs the scheduled scan at any time.
//  • Local log files replaced by structured stdout logging.
//  • The Python RAG service runs as a separate pod/container; this process
//    does NOT start it.

'use strict';

const express      = require('express');
const cron         = require('node-cron');
const path         = require('path');
const cors         = require('cors');
const cookieParser = require('cookie-parser');

// ── Infrastructure ────────────────────────────────────────────────────────────
const Logger      = require('./services/loggerService');
// Install structured stdout logger before anything else logs.
const _logger     = new Logger({ format: 'txt', timestamp: true });

const db          = require('./models/database');
const configModel = require('./models/configModel');
const redis       = require('./services/redisClient');

// ── App services ──────────────────────────────────────────────────────────────
const config           = require('./config/config');
const paperlessService = require('./services/paperlessService');
const AIServiceFactory = require('./services/aiServiceFactory');
const documentModel    = require('./models/document');
const setupService     = require('./services/setupService');
const setupRoutes      = require('./routes/setup');

const swaggerUi   = require('swagger-ui-express');
const swaggerSpec = require('./swagger');

// ── Distributed lock constants ────────────────────────────────────────────────
const LOCK_KEY     = 'paperlessai:scan-lock';
const LOCK_TTL_MS  = 35 * 60 * 1000; // 35 minutes (> max scan interval)
const INSTANCE_ID  = `${require('os').hostname()}-${process.pid}`;

// ── Express setup ─────────────────────────────────────────────────────────────
const app = express();

app.use(cors({
  origin: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-api-key', 'Access-Control-Allow-Private-Network'],
  credentials: false,
}));

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, x-api-key, Access-Control-Allow-Private-Network');
  res.header('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.status(200).end();
  next();
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(cookieParser());

// ── Swagger ───────────────────────────────────────────────────────────────────
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.get('/api-docs/openapi.json', (_req, res) => res.json(swaggerSpec));
app.get('/api-docs.json', (_req, res) => res.redirect('/api-docs/openapi.json'));

// ── View engine ───────────────────────────────────────────────────────────────
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/', setupRoutes);

const authRoutes = require('./routes/auth');
const ragRoutes  = require('./routes/rag');

if (process.env.RAG_SERVICE_ENABLED !== 'false') {
  app.use('/api/rag', ragRoutes);
  app.get('/rag', (_req, res) => res.render('rag', { title: 'Document Questions' }));
}

app.get('/', (_req, res) => res.redirect('/dashboard'));

app.get('/health', async (_req, res) => {
  try {
    const configured = await setupService.isConfigured();
    if (!configured) {
      return res.status(503).json({ status: 'not_configured', message: 'Application setup not completed' });
    }
    // Verify DB reachability
    await db.query('SELECT 1');
    res.json({ status: 'healthy', instance: INSTANCE_ID });
  } catch (error) {
    console.error('[HEALTH] Check failed:', error.message);
    res.status(503).json({ status: 'error', message: error.message });
  }
});

app.use((err, _req, res, _next) => {
  console.error('[ERROR] Unhandled:', err.stack);
  res.status(500).send('Something broke!');
});

// ── Document processing ───────────────────────────────────────────────────────

async function processDocument(doc, existingTags, existingCorrespondentList, existingDocumentTypesList, ownUserId) {
  const isProcessed = await documentModel.isDocumentProcessed(doc.id);
  if (isProcessed) return null;
  await documentModel.setProcessingStatus(doc.id, doc.title, 'processing');

  const documentEditable = await paperlessService.getPermissionOfDocument(doc.id);
  if (!documentEditable) {
    console.log(`[DEBUG] Document ${doc.id} not editable by AI user, skipping`);
    return null;
  }

  let [content, originalData] = await Promise.all([
    paperlessService.getDocumentContent(doc.id),
    paperlessService.getDocument(doc.id),
  ]);

  if (!content || content.length < 10) {
    console.log(`[DEBUG] Document ${doc.id} has no content, skipping`);
    return null;
  }
  if (content.length > 50000) content = content.substring(0, 50000);

  const aiService = AIServiceFactory.getService();
  const analysis  = await aiService.analyzeDocument(content, existingTags, existingCorrespondentList, existingDocumentTypesList, doc.id);
  if (analysis.error) throw new Error(`Document analysis failed: ${analysis.error}`);

  await documentModel.setProcessingStatus(doc.id, doc.title, 'complete');
  return { analysis, originalData };
}

async function buildUpdateData(analysis, doc) {
  const updateData = {};

  if (config.limitFunctions?.activateTagging !== 'no') {
    const { tagIds, errors } = await paperlessService.processTags(analysis.document.tags);
    if (errors.length > 0) console.warn('[WARN] Some tags could not be processed:', errors);
    updateData.tags = tagIds;
  } else if (config.addAIProcessedTag === 'yes') {
    const tags = config.addAIProcessedTags.split(',');
    const { tagIds, errors } = await paperlessService.processTags(tags);
    if (errors.length > 0) console.warn('[WARN] Some tags could not be processed:', errors);
    updateData.tags = tagIds;
  }

  if (config.limitFunctions?.activateTitle !== 'no') {
    updateData.title = analysis.document.title || doc.title;
  }
  updateData.created = analysis.document.document_date || doc.created;

  if (config.limitFunctions?.activateDocumentType !== 'no' && analysis.document.document_type) {
    try {
      const documentType = await paperlessService.getOrCreateDocumentType(analysis.document.document_type);
      if (documentType) updateData.document_type = documentType.id;
    } catch (error) {
      console.error('[ERROR] processing document type:', error.message);
    }
  }

  if (config.limitFunctions?.activateCustomFields !== 'no' && analysis.document.custom_fields) {
    const processedFields  = [];
    const existingFields   = await paperlessService.getExistingCustomFields(doc.id);
    const processedFieldIds = new Set();

    for (const customField of Object.values(analysis.document.custom_fields)) {
      if (!customField.field_name || !customField.value?.trim()) continue;
      const fieldDetails = await paperlessService.findExistingCustomField(customField.field_name);
      if (fieldDetails?.id) {
        processedFields.push({ field: fieldDetails.id, value: customField.value.trim() });
        processedFieldIds.add(fieldDetails.id);
      }
    }
    for (const ef of existingFields) {
      if (!processedFieldIds.has(ef.field)) processedFields.push(ef);
    }
    if (processedFields.length > 0) updateData.custom_fields = processedFields;
  }

  if (config.limitFunctions?.activateCorrespondents !== 'no' && analysis.document.correspondent) {
    try {
      const correspondent = await paperlessService.getOrCreateCorrespondent(analysis.document.correspondent);
      if (correspondent) updateData.correspondent = correspondent.id;
    } catch (error) {
      console.error('[ERROR] processing correspondent:', error.message);
    }
  }

  if (analysis.document.language) updateData.language = analysis.document.language;
  return updateData;
}

async function saveDocumentChanges(docId, updateData, analysis, originalData) {
  const { tags: originalTags, correspondent: originalCorrespondent, title: originalTitle } = originalData;
  await Promise.all([
    documentModel.saveOriginalData(docId, originalTags, originalCorrespondent, originalTitle),
    paperlessService.updateDocument(docId, updateData),
    documentModel.addProcessedDocument(docId, updateData.title),
    documentModel.addOpenAIMetrics(docId, analysis.metrics.promptTokens, analysis.metrics.completionTokens, analysis.metrics.totalTokens),
    documentModel.addToHistory(docId, updateData.tags, updateData.title, analysis.document.correspondent),
  ]);
}

// ── Distributed scan lock ─────────────────────────────────────────────────────
// Uses Redis SET NX PX so only one pod at a time runs the expensive document
// scan. All other pods simply skip their cron tick when the lock is held.

async function acquireLock() {
  const result = await redis.set(LOCK_KEY, INSTANCE_ID, 'NX', 'PX', LOCK_TTL_MS);
  return result === 'OK';
}

async function releaseLock() {
  // Only release if we own the lock (Lua script for atomicity).
  const script = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("del", KEYS[1])
    else
      return 0
    end
  `;
  await redis.eval(script, 1, LOCK_KEY, INSTANCE_ID);
}

// ── Scanning ──────────────────────────────────────────────────────────────────

async function runScan() {
  const locked = await acquireLock();
  if (!locked) {
    console.log(`[SCAN] Another instance (${await redis.get(LOCK_KEY)}) is scanning – skipping`);
    return;
  }

  try {
    let [existingTags, documents, ownUserId, existingCorrespondentList, existingDocumentTypes] = await Promise.all([
      paperlessService.getTags(),
      paperlessService.getAllDocuments(),
      paperlessService.getOwnUserID(),
      paperlessService.listCorrespondentsNames(),
      paperlessService.listDocumentTypesNames(),
    ]);

    existingCorrespondentList  = existingCorrespondentList.map(c => c.name);
    const existingDocumentTypesList = existingDocumentTypes.map(d => d.name);
    const existingTagNames     = existingTags.map(t => t.name);

    for (const doc of documents) {
      try {
        const result = await processDocument(doc, existingTagNames, existingCorrespondentList, existingDocumentTypesList, ownUserId);
        if (!result) continue;
        const updateData = await buildUpdateData(result.analysis, doc);
        await saveDocumentChanges(doc.id, updateData, result.analysis, result.originalData);
      } catch (error) {
        console.error(`[ERROR] processing document ${doc.id}:`, error.message);
      }
    }
  } finally {
    await releaseLock();
    console.log('[SCAN] Completed');
  }
}

async function startScanning() {
  const isConfigured = await setupService.isConfigured();
  if (!isConfigured) {
    console.log('[SCAN] Not configured – skipping document scan');
    return;
  }

  const userId = await paperlessService.getOwnUserID();
  if (!userId) {
    console.error('[SCAN] Failed to get own user ID – aborting scan');
    return;
  }

  if (config.disableAutomaticProcessing === 'yes') {
    console.log('[SCAN] Automatic processing disabled via DISABLE_AUTOMATIC_PROCESSING');
    return;
  }

  console.log(`[SCAN] Starting initial scan (instance: ${INSTANCE_ID})`);
  await runScan();

  const interval = config.scanInterval;
  console.log(`[SCAN] Scheduling recurring scan: ${interval}`);
  cron.schedule(interval, async () => {
    console.log(`[SCAN] Cron tick at ${new Date().toISOString()}`);
    await runScan();
  });
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────

async function gracefulShutdown(signal) {
  console.log(`[SHUTDOWN] Received ${signal}`);
  try {
    await releaseLock();
    await documentModel.closeDatabase();
    console.log('[SHUTDOWN] Clean exit');
    process.exit(0);
  } catch (error) {
    console.error('[SHUTDOWN] Error during shutdown:', error.message);
    process.exit(1);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
process.on('uncaughtException',   (err) => { console.error('[FATAL] Uncaught exception:', err); process.exit(1); });
process.on('unhandledRejection',  (reason) => { console.error('[FATAL] Unhandled rejection:', reason); process.exit(1); });

// ── Startup ───────────────────────────────────────────────────────────────────

async function startServer() {
  const port = process.env.PAPERLESS_AI_PORT || 3000;

  // 1. Initialise PostgreSQL tables
  await db.initializeTables();

  // 2. Load stored config into process.env (env vars from K8s take precedence)
  await configModel.loadIntoProcessEnv();

  // 3. Start HTTP server
  app.listen(port, () => {
    console.log(`[SERVER] Paperless-AI listening on port ${port} (instance: ${INSTANCE_ID})`);
    // 4. Begin document scanning (non-blocking)
    startScanning().catch(err => console.error('[SCAN] Startup error:', err.message));
  });
}

startServer().catch(err => {
  console.error('[FATAL] Server failed to start:', err);
  process.exit(1);
});
