#!/bin/bash
# start-services.sh
# Starts only the Node.js application.
# The Python RAG service, PostgreSQL, Redis, and ChromaDB run as separate
# containers/pods in Docker Compose or Kubernetes.
set -e

echo "Starting Paperless-AI Node.js service..."
exec node server.js
