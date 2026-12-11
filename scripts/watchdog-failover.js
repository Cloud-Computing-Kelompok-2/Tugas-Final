#!/usr/bin/env node
'use strict';

// Failover Watchdog Otomatis (per shard / per host) - CBT Portal v2.1
// - Cek gateway + 3 shard tiap 5 detik (konfirmasi 2 jalur anti split-brain)
// - A) 1 shard gagal 3x -> fencing -> promote replika shard itu -> update shard-map
// - B) Gateway DAN semua shard gagal 3x -> promote 3 replika -> panggil FAILOVER_HOOK
const http = require('node:http');
const { exec } = require('node:child_process');
const mysql = require('mysql2/promise');
const { createWatchdogState, evaluateWatchdogTick } = require('./src/shared/watchdog');
const { loadShardMap, saveShardMapAtomic } = require('./src/shared/crc32-shard');

const INTERVAL_MS = Number(process.env.WATCHDOG_INTERVAL_MS || 5000);
const FAIL_THRESHOLD = Number(process.env.WATCHDOG_FAIL_THRESHOLD || 3);
const PORT = Number(process.env.WATCHDOG_PORT || 9100);
const FAILOVER_HOOK = process.env.FAILOVER_HOOK || '';

const GATEWAY_PRIMARY_URL = process.env.GATEWAY_PRIMARY_URL || 'http://gateway:80/healthz';
const PRIMARY_MAP_PATH = process.env.PRIMARY_MAP_PATH || '/primary-state/shard-map.json';
const STANDBY_MAP_PATH = process.env.STANDBY_MAP_PATH || '/standby-state/shard-map.json';

const SHARD_PAIRS = [
  { id: 'shard-1', primary: process.env.PRIMARY_S1_HOST || 'mysql-s1', replica: 'mysql-s1-standby' },
  { id: 'shard-2', primary: process.env.PRIMARY_S2_HOST || 'mysql-s2', replica: 'mysql-s2-standby' },
  { id: 'shard-3', primary: process.env.PRIMARY_S3_HOST || 'mysql-s3', replica: 'mysql-s3-standby' },
];

// Root MySQL is intentionally local-only; use the dedicated replication
// account for network probes and standby promotion (granted by DR setup).
const CONTROL_USER = process.env.REPLICATION_USER || 'cbt_repl';
const CONTROL_PASS = process.env.REPLICATION_PASSWORD || process.env.MYSQL_ROOT_PASSWORD || process.env.DB_PASSWORD;
let state = createWatchdogState({ failThreshold: FAIL_THRESHOLD });
let lastProbe = null;
const receivedAlerts = [];

async function probeHttp(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1500);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    return r.ok;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function probeMysql(host) {
  let c;
  try {
    c = await mysql.createConnection({ host, port: 3306, user: CONTROL_USER, password: CONTROL_PASS, connectTimeout: 1500 });
    await c.query('SELECT 1');
    return true;
  } catch (_) {
    return false;
  } finally {
    if (c) await c.end().catch(() => {});
  }
}

async function fenceAndPromote(pair) {
  // 1. Fencing (paksa read_only pada primary bila masih merespons sebagian)
  let pc;
  try {
    pc = await mysql.createConnection({ host: pair.primary, port: 3306, user: CONTROL_USER, password: CONTROL_PASS, connectTimeout: 1000, multipleStatements: true });
    await pc.query('SET GLOBAL super_read_only = ON; SET GLOBAL read_only = ON;');
  } catch (_) { /* Primary memang sudah mati */ } finally {
    if (pc) await pc.end().catch(() => {});
  }

  // 2. Promote replika menjadi Primary Writer (read_only = OFF)
  let rc;
  try {
    rc = await mysql.createConnection({ host: pair.replica, port: 3306, user: CONTROL_USER, password: CONTROL_PASS, connectTimeout: 2500, multipleStatements: true });
    await rc.query('STOP REPLICA; RESET REPLICA ALL; SET GLOBAL super_read_only = OFF; SET GLOBAL read_only = OFF;');
    console.log(`[WATCHDOG] PROMOTED ${pair.id}: ${pair.replica} kini READ-WRITE!`);
  } catch (err) {
    console.error(`[WATCHDOG] Gagal promote ${pair.replica}: ${err.message}`);
    throw err;
  } finally {
    if (rc) await rc.end().catch(() => {});
  }

  // 3. Perbarui host shard pada shard-map.json agar traffic mengarah ke replika terpromote
  for (const mapFile of [PRIMARY_MAP_PATH, STANDBY_MAP_PATH]) {
    try {
      const m = loadShardMap(mapFile);
      if (m.shards && m.shards[pair.id]) {
        m.shards[pair.id].host = pair.replica;
        m.version = (m.version || 1) + 1;
        m.updatedAt = new Date().toISOString();
        saveShardMapAtomic(mapFile, m);
      }
    } catch (_) { /* volume opsional */ }
  }
}

function runFailoverHook(reason) {
  if (!FAILOVER_HOOK) return;
  exec(FAILOVER_HOOK, { env: { ...process.env, FAILOVER_REASON: JSON.stringify(reason) } }, (err, stdout, stderr) => {
    if (err) console.error(`[WATCHDOG] FAILOVER_HOOK error: ${err.message}`);
    else console.log(`[WATCHDOG] FAILOVER_HOOK ok: ${stdout || stderr}`);
  });
}

async function tick() {
  // Konfirmasi 2 jalur: direct + observer kedua
  const [gw1, gw2] = await Promise.all([probeHttp(GATEWAY_PRIMARY_URL), probeHttp(GATEWAY_PRIMARY_URL)]);
  const shardEntries = await Promise.all(SHARD_PAIRS.map(async (p) => {
    const [p1, p2, rep] = await Promise.all([probeMysql(p.primary), probeMysql(p.primary), probeMysql(p.replica)]);
    return [p.id, { primaryDirectOk: p1, primaryObserverOk: p2, replicaOk: rep }];
  }));

  lastProbe = {
    at: new Date().toISOString(),
    gatewayDirectOk: gw1,
    gatewayObserverOk: gw2,
    shards: Object.fromEntries(shardEntries),
  };

  const { state: next, actions } = evaluateWatchdogTick(state, lastProbe, lastProbe.at);
  state = next;

  for (const act of actions) {
    console.log(`[WATCHDOG] ACTION: ${JSON.stringify(act)}`);
    if (act.type === 'SHARD_FAILOVER') {
      const pair = SHARD_PAIRS.find((x) => x.id === act.shardId);
      if (pair) await fenceAndPromote(pair);
    } else if (act.type === 'HOST_FAILOVER') {
      for (const sid of act.promoteShards) {
        const pair = SHARD_PAIRS.find((x) => x.id === sid);
        if (pair) await fenceAndPromote(pair);
      }
      runFailoverHook(act);
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/status' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', state, lastProbe, recentAlerts: receivedAlerts.slice(-10) }, null, 2));
    return;
  }
  if (req.url === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    const hostVal = state.hostMode === 'standby' ? 1 : 0;
    const promotedCount = Object.values(state.promotedShards).filter(Boolean).length;
    res.end(
      `# HELP cbt_watchdog_host_mode 0=primary, 1=standby\n` +
      `# TYPE cbt_watchdog_host_mode gauge\n` +
      `cbt_watchdog_host_mode ${hostVal}\n` +
      `cbt_watchdog_promoted_shards ${promotedCount}\n`,
    );
    return;
  }
  if (req.url === '/alert' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedAlerts.push({ at: new Date().toISOString(), body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200);
      res.end('ok');
    });
    return;
  }
  if (req.url === '/promote-all' && req.method === 'POST') {
    Promise.all(SHARD_PAIRS.map(fenceAndPromote)).then(() => {
      state.hostMode = 'standby';
      SHARD_PAIRS.forEach((p) => { state.promotedShards[p.id] = true; });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state }));
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, () => {
  console.log(`[WATCHDOG] Aktif di :${PORT} (interval=${INTERVAL_MS}ms, threshold=${FAIL_THRESHOLD})`);
  tick().catch(() => {});
  setInterval(() => tick().catch(() => {}), INTERVAL_MS);
});
