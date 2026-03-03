// services/redisClient.js
// Shared Redis client for all services that need a distributed store:
//   • Chat session storage (chatService.js)
//   • Distributed processing lock (server.js)
//
// Requires REDIS_URL environment variable, e.g.:
//   redis://redis:6379
//   redis://:password@redis:6379/0
//
// The client reconnects automatically on disconnect (ioredis default).

const Redis = require('ioredis');

let client = null;

function getClient() {
  if (client) return client;

  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new Error(
      'REDIS_URL environment variable is required. ' +
      'Example: redis://redis:6379'
    );
  }

  client = new Redis(redisUrl, {
    // Retry with exponential back-off, up to 30 s
    retryStrategy(times) {
      const delay = Math.min(times * 200, 30000);
      return delay;
    },
    lazyConnect: false,
    enableReadyCheck: true,
    maxRetriesPerRequest: 3,
  });

  client.on('connect',     ()    => console.log('[REDIS] Connected'));
  client.on('ready',       ()    => console.log('[REDIS] Ready'));
  client.on('error',       (err) => console.error('[REDIS] Error:', err.message));
  client.on('reconnecting',()    => console.log('[REDIS] Reconnecting…'));

  return client;
}

// Export a Proxy that lazily initialises the client on first use.
// This avoids crashing at module-load time if REDIS_URL is not yet set.
module.exports = new Proxy({}, {
  get(_target, prop) {
    return getClient()[prop].bind(getClient());
  },
});
