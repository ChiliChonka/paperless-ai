// models/document.js
// PostgreSQL-backed document model. Replaces the previous SQLite (better-sqlite3)
// implementation so that multiple application instances share the same data store
// and can be scaled horizontally in Kubernetes without file-lock conflicts.

const db = require('./database');

module.exports = {
  // ─── Processed documents ────────────────────────────────────────────────────

  async addProcessedDocument(documentId, title) {
    try {
      const result = await db.query(
        `INSERT INTO processed_documents (document_id, title)
         VALUES ($1, $2)
         ON CONFLICT (document_id) DO UPDATE
           SET last_updated = NOW()
         RETURNING id`,
        [documentId, title]
      );
      if (result.rowCount > 0) {
        console.log(`[DEBUG] Document ${title} upserted in processed_documents`);
        return true;
      }
      return false;
    } catch (error) {
      console.error('[ERROR] adding document:', error.message);
      return false;
    }
  },

  async getProcessedDocuments() {
    try {
      const result = await db.query('SELECT * FROM processed_documents');
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting processed documents:', error.message);
      return [];
    }
  },

  async getProcessedDocumentsCount() {
    try {
      const result = await db.query('SELECT COUNT(*)::int AS count FROM processed_documents');
      return result.rows[0].count;
    } catch (error) {
      console.error('[ERROR] getting processed documents count:', error.message);
      return 0;
    }
  },

  async isDocumentProcessed(documentId) {
    try {
      const result = await db.query(
        'SELECT 1 FROM processed_documents WHERE document_id = $1',
        [documentId]
      );
      return result.rowCount > 0;
    } catch (error) {
      console.error('[ERROR] checking document:', error.message);
      // Return true on error to avoid double-processing.
      return true;
    }
  },

  async deleteAllDocuments() {
    try {
      await db.query('DELETE FROM processed_documents');
      console.log('[DEBUG] All processed_documents deleted');
      await db.query('DELETE FROM history_documents');
      console.log('[DEBUG] All history_documents deleted');
      await db.query('DELETE FROM original_documents');
      console.log('[DEBUG] All original_documents deleted');
      return true;
    } catch (error) {
      console.error('[ERROR] deleting documents:', error.message);
      return false;
    }
  },

  async deleteDocumentsIdList(idList) {
    try {
      console.log('[DEBUG] Received idList:', idList);

      const ids = Array.isArray(idList) ? idList : (idList?.ids || []);
      if (!Array.isArray(ids) || ids.length === 0) {
        console.error('[ERROR] Invalid input: must provide an array of ids');
        return false;
      }

      const numericIds = ids.map(id => parseInt(id, 10));
      const placeholders = numericIds.map((_, i) => `$${i + 1}`).join(', ');

      await db.query(`DELETE FROM processed_documents WHERE document_id IN (${placeholders})`, numericIds);
      await db.query(`DELETE FROM history_documents WHERE document_id IN (${placeholders})`, numericIds);
      await db.query(`DELETE FROM original_documents WHERE document_id IN (${placeholders})`, numericIds);

      console.log(`[DEBUG] Documents with IDs ${numericIds.join(', ')} deleted`);
      return true;
    } catch (error) {
      console.error('[ERROR] deleting documents:', error.message);
      return false;
    }
  },

  // ─── AI Metrics ─────────────────────────────────────────────────────────────

  async addOpenAIMetrics(documentId, promptTokens, completionTokens, totalTokens) {
    try {
      const result = await db.query(
        `INSERT INTO openai_metrics (document_id, prompt_tokens, completion_tokens, total_tokens)
         VALUES ($1, $2, $3, $4)`,
        [documentId, promptTokens, completionTokens, totalTokens]
      );
      if (result.rowCount > 0) {
        console.log(`[DEBUG] Metrics added for document ${documentId}`);
        return true;
      }
      return false;
    } catch (error) {
      console.error('[ERROR] adding metrics:', error.message);
      return false;
    }
  },

  async getMetrics() {
    try {
      const result = await db.query('SELECT * FROM openai_metrics');
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting metrics:', error.message);
      return [];
    }
  },

  // ─── History ─────────────────────────────────────────────────────────────────

  async addToHistory(documentId, tagIds, title, correspondent) {
    try {
      const tagIdsString = JSON.stringify(tagIds);
      const result = await db.query(
        `INSERT INTO history_documents (document_id, tags, title, correspondent)
         VALUES ($1, $2, $3, $4)`,
        [documentId, tagIdsString, title, correspondent]
      );
      if (result.rowCount > 0) {
        console.log(`[DEBUG] Document ${title} added to history`);
        return true;
      }
      return false;
    } catch (error) {
      console.error('[ERROR] adding to history:', error.message);
      return false;
    }
  },

  async getHistory(id) {
    try {
      if (id) {
        const result = await db.query(
          'SELECT * FROM history_documents WHERE document_id = $1 LIMIT 1',
          [id]
        );
        return result.rows[0] || null;
      }
      const result = await db.query('SELECT * FROM history_documents');
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting history for id:', id, error.message);
      return [];
    }
  },

  async getAllHistory() {
    try {
      const result = await db.query('SELECT * FROM history_documents');
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting history:', error.message);
      return [];
    }
  },

  async getHistoryDocumentsCount() {
    try {
      const result = await db.query('SELECT COUNT(*)::int AS count FROM history_documents');
      return result.rows[0].count;
    } catch (error) {
      console.error('[ERROR] getting history documents count:', error.message);
      return 0;
    }
  },

  async getPaginatedHistory(limit, offset) {
    try {
      const result = await db.query(
        'SELECT * FROM history_documents ORDER BY created_at DESC LIMIT $1 OFFSET $2',
        [limit, offset]
      );
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting paginated history:', error.message);
      return [];
    }
  },

  // ─── Original data ──────────────────────────────────────────────────────────

  async saveOriginalData(documentId, tags, correspondent, title) {
    try {
      const tagsString = JSON.stringify(tags);
      const result = await db.query(
        `INSERT INTO original_documents (document_id, title, tags, correspondent)
         VALUES ($1, $2, $3, $4)`,
        [documentId, title, tagsString, correspondent]
      );
      if (result.rowCount > 0) {
        console.log(`[DEBUG] Original data for document ${title} saved`);
        return true;
      }
      return false;
    } catch (error) {
      console.error('[ERROR] saving original data:', error.message);
      return false;
    }
  },

  async getOriginalData(id) {
    try {
      if (id) {
        const result = await db.query(
          'SELECT * FROM original_documents WHERE document_id = $1 LIMIT 1',
          [id]
        );
        return result.rows[0] || null;
      }
      const result = await db.query('SELECT * FROM original_documents');
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting original data for id:', id, error.message);
      return [];
    }
  },

  async getAllOriginalData() {
    try {
      const result = await db.query('SELECT * FROM original_documents');
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting original data:', error.message);
      return [];
    }
  },

  // ─── Users ──────────────────────────────────────────────────────────────────

  async addUser(username, password) {
    try {
      await db.query('DELETE FROM users');
      const result = await db.query(
        'INSERT INTO users (username, password) VALUES ($1, $2)',
        [username, password]
      );
      if (result.rowCount > 0) {
        console.log(`[DEBUG] User ${username} added`);
        return true;
      }
      return false;
    } catch (error) {
      console.error('[ERROR] adding user:', error.message);
      return false;
    }
  },

  async getUser(username) {
    try {
      const result = await db.query(
        'SELECT * FROM users WHERE username = $1',
        [username]
      );
      return result.rows[0] || null;
    } catch (error) {
      console.error('[ERROR] getting user:', error.message);
      return null;
    }
  },

  async getUsers() {
    try {
      const result = await db.query('SELECT * FROM users');
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting users:', error.message);
      return [];
    }
  },

  // ─── Statistics ─────────────────────────────────────────────────────────────

  async getProcessingTimeStats() {
    try {
      const result = await db.query(`
        SELECT
          EXTRACT(HOUR FROM processed_at)::int AS hour,
          COUNT(*)::int AS count
        FROM processed_documents
        WHERE processed_at::date = CURRENT_DATE
        GROUP BY hour
        ORDER BY hour
      `);
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting processing time stats:', error.message);
      return [];
    }
  },

  async getTokenDistribution() {
    try {
      const result = await db.query(`
        SELECT
          CASE
            WHEN total_tokens < 1000  THEN '0-1k'
            WHEN total_tokens < 2000  THEN '1k-2k'
            WHEN total_tokens < 3000  THEN '2k-3k'
            WHEN total_tokens < 4000  THEN '3k-4k'
            WHEN total_tokens < 5000  THEN '4k-5k'
            ELSE '5k+'
          END AS range,
          COUNT(*)::int AS count
        FROM openai_metrics
        GROUP BY range
        ORDER BY range
      `);
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting token distribution:', error.message);
      return [];
    }
  },

  async getDocumentTypeStats() {
    try {
      const result = await db.query(`
        SELECT
          SPLIT_PART(title, ' ', 1) AS type,
          COUNT(*)::int AS count
        FROM processed_documents
        GROUP BY type
      `);
      return result.rows;
    } catch (error) {
      console.error('[ERROR] getting document type stats:', error.message);
      return [];
    }
  },

  // ─── Processing status ──────────────────────────────────────────────────────

  async setProcessingStatus(documentId, title, status) {
    try {
      if (status === 'complete') {
        const result = await db.query(
          'DELETE FROM processing_status WHERE document_id = $1',
          [documentId]
        );
        return result.rowCount > 0;
      }
      const result = await db.query(
        `INSERT INTO processing_status (document_id, title, status)
         VALUES ($1, $2, $3)
         ON CONFLICT (document_id) DO UPDATE
           SET status = EXCLUDED.status,
               start_time = NOW()`,
        [documentId, title, status]
      );
      return result.rowCount > 0;
    } catch (error) {
      console.error('[ERROR] updating processing status:', error.message);
      return false;
    }
  },

  async getCurrentProcessingStatus() {
    try {
      const activeResult = await db.query(`
        SELECT * FROM processing_status
        WHERE start_time >= NOW() - INTERVAL '30 seconds'
        ORDER BY start_time DESC
        LIMIT 1
      `);
      const active = activeResult.rows[0] || null;

      const lastResult = await db.query(`
        SELECT document_id, title, processed_at
        FROM processed_documents
        ORDER BY processed_at DESC
        LIMIT 1
      `);
      const lastProcessed = lastResult.rows[0] || null;

      const todayResult = await db.query(`
        SELECT COUNT(*)::int AS count
        FROM processed_documents
        WHERE processed_at::date = CURRENT_DATE
      `);
      const processedToday = todayResult.rows[0].count;

      return {
        currentlyProcessing: active ? {
          documentId: active.document_id,
          title: active.title,
          startTime: active.start_time,
          status: active.status,
        } : null,
        lastProcessed: lastProcessed ? {
          documentId: lastProcessed.document_id,
          title: lastProcessed.title,
          processed_at: lastProcessed.processed_at,
        } : null,
        processedToday,
        isProcessing: !!active,
      };
    } catch (error) {
      console.error('[ERROR] getting current processing status:', error.message);
      return {
        currentlyProcessing: null,
        lastProcessed: null,
        processedToday: 0,
        isProcessing: false,
      };
    }
  },

  // ─── Compatibility stub ─────────────────────────────────────────────────────
  // The PostgreSQL pool is managed externally; no explicit close needed.
  async closeDatabase() {
    console.log('[DEBUG] closeDatabase() called – PostgreSQL pool manages connections automatically');
  },
};
