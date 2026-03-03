// ecosystem.config.js
// PM2 configuration – kept for local development only.
// In Docker / Kubernetes use "node server.js" directly (CMD in Dockerfile).
// Scaling is handled by Kubernetes HPA / Docker Compose --scale, not PM2 instances.
module.exports = {
  apps: [{
    name: 'paperless-ai',
    script: 'server.js',
    instances: 1,          // Always 1 per container; scale via K8s replicas
    autorestart: true,
    watch: false,
    max_memory_restart: '1G',
    env: {
      NODE_ENV: 'production'
    },
    exp_backoff_restart_delay: 100
  }]
};