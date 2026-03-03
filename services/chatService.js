// services/chatService.js
// Document-chat service backed by Redis for session storage.
//
// Replacing the previous in-memory Map with Redis means:
//   • Chat sessions survive pod restarts.
//   • Any instance in the Kubernetes cluster can continue a session
//     that was started on a different pod.
//   • Sessions expire automatically (TTL = CHAT_SESSION_TTL_SECONDS).

const PaperlessService = require('./paperlessService');
const { OpenAI } = require('openai');
const redis = require('./redisClient');

const CHAT_TTL_SECONDS = parseInt(process.env.CHAT_SESSION_TTL_SECONDS || '7200', 10); // 2 hours
const CHAT_KEY_PREFIX  = 'chat:';

function chatKey(documentId) {
  return `${CHAT_KEY_PREFIX}${documentId}`;
}

class ChatService {
  // ─── Session helpers ──────────────────────────────────────────────────────

  async _getSession(documentId) {
    const raw = await redis.get(chatKey(documentId));
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async _setSession(documentId, data) {
    await redis.set(chatKey(documentId), JSON.stringify(data), 'EX', CHAT_TTL_SECONDS);
  }

  async _deleteSession(documentId) {
    await redis.del(chatKey(documentId));
  }

  // ─── Public API ──────────────────────────────────────────────────────────

  async initializeChat(documentId) {
    try {
      const document = await PaperlessService.getDocument(documentId);
      let documentContent;

      try {
        documentContent = await PaperlessService.getDocumentContent(documentId);
      } catch {
        console.warn(`[CHAT] Could not get content for document ${documentId}`);
        documentContent = '';
      }

      const session = {
        documentTitle: document.title,
        messages: [
          {
            role: 'system',
            content: `You are a helpful assistant for the document "${document.title}".
                     Use the following document content as context for your responses.
                     If you don't know something or it's not in the document, please say so honestly.

                     Document content:
                     ${documentContent}`,
          },
        ],
      };

      await this._setSession(documentId, session);
      return { documentTitle: document.title, initialized: true };
    } catch (error) {
      console.error(`[CHAT] Error initializing chat for document ${documentId}:`, error.message);
      throw error;
    }
  }

  async chatExists(documentId) {
    const exists = await redis.exists(chatKey(documentId));
    return exists === 1;
  }

  async getChatHistory(documentId) {
    const session = await this._getSession(documentId);
    return session ? session.messages : [];
  }

  async sendMessageStream(documentId, userMessage, res) {
    try {
      let session = await this._getSession(documentId);
      if (!session) {
        await this.initializeChat(documentId);
        session = await this._getSession(documentId);
      }

      session.messages.push({ role: 'user', content: userMessage });

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      let fullResponse = '';
      const aiProvider = process.env.AI_PROVIDER;

      const streamAndCollect = async (openaiClient, model) => {
        const stream = await openaiClient.chat.completions.create({
          model,
          messages: session.messages,
          stream: true,
        });
        for await (const chunk of stream) {
          const content = chunk.choices[0]?.delta?.content || '';
          if (content) {
            fullResponse += content;
            res.write(`data: ${JSON.stringify({ content })}\n\n`);
          }
        }
      };

      if (aiProvider === 'openai') {
        await streamAndCollect(
          new OpenAI({ apiKey: process.env.OPENAI_API_KEY }),
          process.env.OPENAI_MODEL || 'gpt-4'
        );
      } else if (aiProvider === 'custom') {
        await streamAndCollect(
          new OpenAI({ baseURL: process.env.CUSTOM_BASE_URL, apiKey: process.env.CUSTOM_API_KEY }),
          process.env.CUSTOM_MODEL
        );
      } else if (aiProvider === 'azure') {
        await streamAndCollect(
          new OpenAI({
            apiKey: process.env.AZURE_API_KEY,
            baseURL: `${process.env.AZURE_ENDPOINT}/openai/deployments/${process.env.AZURE_DEPLOYMENT_NAME}`,
            defaultQuery: { 'api-version': process.env.AZURE_API_VERSION },
          }),
          process.env.AZURE_DEPLOYMENT_NAME
        );
      } else if (aiProvider === 'ollama') {
        await streamAndCollect(
          new OpenAI({ baseURL: `${process.env.OLLAMA_API_URL}/v1`, apiKey: 'ollama' }),
          process.env.OLLAMA_MODEL
        );
      } else {
        throw new Error('AI Provider not configured');
      }

      session.messages.push({ role: 'assistant', content: fullResponse });
      await this._setSession(documentId, session);

      res.write('data: [DONE]\n\n');
      res.end();
    } catch (error) {
      console.error('[CHAT] Error in sendMessageStream:', error.message);
      res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
      res.end();
    }
  }

  async cleanup() {
    // Sessions expire via Redis TTL; nothing to clean up explicitly.
    console.log('[CHAT] cleanup() called – Redis TTL handles session expiry');
  }
}

module.exports = new ChatService();
