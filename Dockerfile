# Dockerfile – Paperless-AI Node.js application
#
# This container runs ONLY the Node.js web application.
# The Python RAG service runs as a separate container (see Dockerfile.rag).
# PostgreSQL, Redis, and ChromaDB also run as separate containers/pods.
#
# Required environment variables at runtime:
#   DATABASE_URL    – postgresql://user:pass@host:5432/db
#   REDIS_URL       – redis://host:6379
#   RAG_SERVICE_URL – http://rag-service:8000

FROM node:22-slim

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends curl && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --only=production && npm cache clean --force

COPY . .

# Non-root user for security
RUN groupadd -r appuser && useradd -r -g appuser appuser && \
    chown -R appuser:appuser /app
USER appuser

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
    CMD curl -f http://localhost:${PAPERLESS_AI_PORT:-3000}/health || exit 1

ENV NODE_ENV=production

CMD ["node", "server.js"]
