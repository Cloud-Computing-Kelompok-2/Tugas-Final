// Kode bersama untuk microservice CBT Portal v2.1:
// - Shard Router (crc32(nim) % 64 -> 64 bucket -> shard-map -> MySQL shard pool)
// - Stateless Signed Session Cookie (HMAC-SHA256) + mirror ke tabel `sessions` Shard 1
// - Healthcheck (/health: SELECT 1 ke seluruh shard aktif) & Prometheus /metrics
// - Pemanggilan internal antar-service (INTERNAL_TOKEN + x-shard-id + retry/timeout)
require('dotenv').config();
const crypto = require('node:crypto');
const os = require('node:os');
const express = require('express');
const { createShardRouter } = require('./shard-router');
const { createStatelessSessionMiddleware } = require('./stateless-session');

function need(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Environment variable ${name} wajib diisi (lihat .env.example).`);
    process.exit(1);
  }
  return v;
}

const INTERNAL_TOKEN = need('INTERNAL_TOKEN');
const SESSION_SECRET = need('SESSION_SECRET');
const DB_USER = need('DB_USER');
const DB_PASSWORD = need('DB_PASSWORD');

function createApp(name, { mirrorSessionsToShard1 = true } = {}) {
  const router = createShardRouter({ user: DB_USER, password: DB_PASSWORD });
  const app = express();
  app.set('trust proxy', +(process.env.TRUST_PROXY || 1));
  app.disable('x-powered-by');

  const metricsState = {
    requestsTotal: 0,
    errors5xx: 0,
    latencySumMs: 0,
    shardQueries: {},
  };

  app.get('/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const s = await router.pingAll();
      if (!s.healthy) {
        return res.status(503).json({
          status: 'unavailable',
          service: name,
          worker: process.env.HOSTNAME || os.hostname(),
          ...s,
        });
      }
      res.json({
        status: 'ok',
        service: name,
        worker: process.env.HOSTNAME || os.hostname(),
        ...s,
      });
    } catch (err) {
      console.error(`[${name}] readiness query failed:`, err.message);
      res.status(503).json({ status: 'unavailable', service: name, error: err.message });
    }
  });

  app.get('/metrics', async (req, res) => {
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    const avgMs = metricsState.requestsTotal
      ? (metricsState.latencySumMs / metricsState.requestsTotal).toFixed(2)
      : '0';
    const map = router.getMap();
    const lines = [
      '# HELP cbt_http_requests_total Total HTTP requests handled by this worker',
      '# TYPE cbt_http_requests_total counter',
      `cbt_http_requests_total{service="${name}"} ${metricsState.requestsTotal}`,
      '# HELP cbt_http_errors_5xx_total Total 5xx responses',
      '# TYPE cbt_http_errors_5xx_total counter',
      `cbt_http_errors_5xx_total{service="${name}"} ${metricsState.errors5xx}`,
      '# HELP cbt_http_latency_avg_ms Average HTTP request latency in ms',
      '# TYPE cbt_http_latency_avg_ms gauge',
      `cbt_http_latency_avg_ms{service="${name}"} ${avgMs}`,
      '# HELP cbt_active_shards Number of active DB shards known by this worker',
      '# TYPE cbt_active_shards gauge',
      `cbt_active_shards{service="${name}"} ${router.getActiveShards().length}`,
      '# HELP cbt_shard_map_version Current shard-map version',
      '# TYPE cbt_shard_map_version gauge',
      `cbt_shard_map_version{service="${name}"} ${map.version || 1}`,
    ];
    for (const [sid, count] of Object.entries(metricsState.shardQueries)) {
      lines.push(`cbt_shard_requests_total{service="${name}",shard="${sid}"} ${count}`);
    }
    res.send(lines.join('\n') + '\n');
  });

  app.use((req, res, next) => {
    if (req.path === '/health' || req.path === '/metrics') return next();
    const t0 = Date.now();
    res.on('finish', () => {
      metricsState.requestsTotal++;
      metricsState.latencySumMs += Date.now() - t0;
      if (res.statusCode >= 500) metricsState.errors5xx++;
      const sid = req.session && req.session.shard;
      if (sid) metricsState.shardQueries[sid] = (metricsState.shardQueries[sid] || 0) + 1;
      if (process.env.NODE_ENV !== 'production' || process.env.ENABLE_ACCESS_LOG === 'true') {
        console.log(`[${name}] ${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${Date.now() - t0}ms shard=${sid || '-'}`);
      }
    });
    next();
  });

  app.use(express.json({ limit: '100kb' }));

  app.use(createStatelessSessionMiddleware({
    secret: SESSION_SECRET,
    secure: process.env.COOKIE_SECURE === 'true',
    shard1PoolFn: mirrorSessionsToShard1 ? () => router.poolByShardId('shard-1').pool : null,
  }));

  return { app, router };
}

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => {
    console.error(e.message);
    if (e.code === 'UPSTREAM_UNAVAILABLE') {
      return res.status(503).json({ error: 'layanan_sementara_tidak_tersedia' });
    }
    res.status(500).json({ error: 'server_error' });
  });
}

const auth = (req, res, next) =>
  (req.session && req.session.studentId ? next() : res.status(401).json({ error: 'unauthorized' }));

const pengawasOnly = (req, res, next) => {
  if (!req.session || !req.session.studentId) return res.status(401).json({ error: 'unauthorized' });
  if (req.session.role !== 'pengawas') return res.status(403).json({ error: 'hanya pengawas/admin' });
  return next();
};

function internalOnly(req, res, next) {
  const given = Buffer.from(String(req.get('x-internal-token') || ''));
  const want = Buffer.from(INTERNAL_TOKEN);
  if (given.length === want.length && crypto.timingSafeEqual(given, want)) return next();
  res.status(403).json({ error: 'forbidden' });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callService(baseUrl, path, { method = 'GET', body, shardId = '', timeout = 5000, retries = 3 } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const headers = { 'content-type': 'application/json', 'x-internal-token': INTERNAL_TOKEN };
      if (shardId) headers['x-shard-id'] = shardId;
      const r = await fetch(baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (r.status >= 500) throw new Error(`upstream ${r.status}`);
      const data = await r.json().catch(() => null);
      return { status: r.status, data };
    } catch (e) {
      last = e;
      if (i < retries) await sleep(100 * 2 ** i + Math.random() * 50);
    } finally {
      clearTimeout(timer);
    }
  }
  const err = new Error(`${baseUrl}${path} gagal: ${last && last.message}`);
  err.code = 'UPSTREAM_UNAVAILABLE';
  throw err;
}

function start(app, router, name) {
  const port = +(process.env.PORT || 3000);
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (res.headersSent) return next(err);
    const status = err.status && err.status < 500 ? err.status : 500;
    if (status === 500) console.error(err.message);
    res.status(status).json({ error: status === 500 ? 'server_error' : 'request_tidak_valid' });
  });

  router.pingAll()
    .then((s) => {
      if (!s.healthyCount) throw new Error('Tidak ada shard MySQL yang terhubung');
      const server = app.listen(port, () => console.log(`[${name}] berjalan di port ${port} (shards aktif: ${s.activeShards})`));
      server.keepAliveTimeout = 65000;
      server.headersTimeout = 66000;
      ['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => {
        console.log(`[${name}] ${sig} diterima, menutup server...`);
        server.close(() => router.end().finally(() => process.exit(0)));
        setTimeout(() => process.exit(0), 8000).unref();
      }));
    })
    .catch((e) => { console.error(`[${name}] gagal startup:`, e.message); process.exit(1); });
}

module.exports = { createApp, wrap, auth, pengawasOnly, internalOnly, callService, start };
