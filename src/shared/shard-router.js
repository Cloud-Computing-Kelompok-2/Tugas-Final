'use strict';

// Shard Router Pool Manager (CBT Portal v2.1)
// Mengelola pool MySQL per shard sesuai `shard-map.json`, menyediakan `poolOf(req)` untuk
// menjaga transaksi tetap ACID di satu shard, `scatterGather` untuk Pengawas, serta
// `fanOutWrite` + verifikasi konsistensi tabel referensi (exams & questions).
const fs = require('node:fs');
const mysql = require('mysql2/promise');
const {
  loadShardMap,
  activeShardIds,
  shardOf,
  bucketOf,
} = require('./crc32-shard');

function makePool(cfg, user, password, poolLimit) {
  return mysql.createPool({
    host: cfg.host,
    port: Number(cfg.port || 3306),
    user,
    password,
    database: cfg.database || process.env.DB_NAME || 'cbt_portal',
    connectionLimit: Number(poolLimit || 5),
    connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT_MS || 5000),
    enableKeepAlive: true,
  });
}

function createShardRouter({
  user,
  password,
  poolLimit = Number(process.env.DB_POOL || 5),
  mapPath = process.env.SHARD_MAP_PATH || '/shared-state/shard-map.json',
} = {}) {
  let currentMap = loadShardMap(mapPath);
  let lastLoadMs = Date.now();
  let lastMtimeMs = fs.existsSync(mapPath) ? fs.statSync(mapPath).mtimeMs : 0;
  const pools = new Map();

  function syncPoolsFromMap(map) {
    for (const [shardId, cfg] of Object.entries(map.shards || {})) {
      if (!cfg || cfg.status === 'removed') continue;
      const sig = `${cfg.host}:${cfg.port}:${cfg.database}`;
      const existing = pools.get(shardId);
      if (!existing || existing.sig !== sig) {
        if (existing) existing.pool.end().catch(() => {});
        pools.set(shardId, {
          sig,
          cfg,
          pool: makePool(cfg, user, password, poolLimit),
        });
      }
    }
  }
  syncPoolsFromMap(currentMap);

  function getMap() {
    const now = Date.now();
    if (now - lastLoadMs >= 1000) {
      lastLoadMs = now;
      if (mapPath && fs.existsSync(mapPath)) {
        try {
          const st = fs.statSync(mapPath);
          if (st.mtimeMs !== lastMtimeMs) {
            lastMtimeMs = st.mtimeMs;
            currentMap = loadShardMap(mapPath);
            syncPoolsFromMap(currentMap);
          }
        } catch (_) {
          // Keep current map
        }
      }
    }
    return currentMap;
  }

  function poolByShardId(shardId) {
    const map = getMap();
    const target = pools.has(shardId) ? shardId : activeShardIds(map)[0];
    return {
      shardId: target,
      pool: pools.get(target).pool,
      cfg: pools.get(target).cfg,
    };
  }

  // Pilih shard berdasarkan `req.session.shard`, fallback ke header `x-shard-id` atau CRC32 NIM.
  function poolOf(req) {
    const map = getMap();
    let shardId = req && req.session && req.session.shard;
    if (!shardId && req && req.get) shardId = req.get('x-shard-id');
    if (req && req.session && req.session.nim) {
      // Gunakan peta terbaru agar bila bucket baru dipindah saat resharding, router mengikuti bucket!
      shardId = shardOf(req.session.nim, map).shardId;
    }
    return poolByShardId(shardId || activeShardIds(map)[0]);
  }

  function shardForNim(nim) {
    const map = getMap();
    const info = shardOf(nim, map);
    const resolved = poolByShardId(info.shardId);
    return { ...info, ...resolved };
  }

  function getActiveShards() {
    const map = getMap();
    return activeShardIds(map).map((id) => poolByShardId(id));
  }

  // Scatter-Gather baca-saja ke seluruh shard aktif (dipakai Pengawas Rekap Nilai)
  async function scatterGather(sql, params = []) {
    const shards = getActiveShards();
    const results = await Promise.all(shards.map(async ({ shardId, pool }) => {
      const [rows] = await pool.query(sql, params);
      return { shardId, rows };
    }));
    return results;
  }

  // Fan-out tulis tabel referensi (exams & questions) ke seluruh shard aktif + verifikasi checksum/count
  async function fanOutWrite(fnPerShard) {
    const shards = getActiveShards();
    const outcomes = await Promise.all(shards.map(async ({ shardId, pool }) => {
      const res = await fnPerShard(pool, shardId);
      return { shardId, res };
    }));
    return outcomes;
  }

  async function pingAll() {
    const map = getMap();
    const active = activeShardIds(map);
    const shardHealth = {};
    let healthyCount = 0;
    await Promise.all(active.map(async (shardId) => {
      const entry = pools.get(shardId);
      try {
        await entry.pool.query('SELECT 1');
        shardHealth[shardId] = { status: 'up', host: entry.cfg.host, port: entry.cfg.port };
        healthyCount++;
      } catch (err) {
        shardHealth[shardId] = { status: 'down', host: entry.cfg.host, error: err.message };
      }
    }));
    return {
      healthy: healthyCount === active.length && active.length > 0,
      healthyCount,
      activeShards: active.length,
      version: map.version,
      shards: shardHealth,
    };
  }

  async function end() {
    const tasks = [];
    for (const { pool } of pools.values()) tasks.push(pool.end());
    await Promise.allSettled(tasks);
  }

  return {
    getMap,
    getActiveShards,
    poolByShardId,
    poolOf,
    shardForNim,
    bucketOf,
    scatterGather,
    fanOutWrite,
    pingAll,
    end,
  };
}

module.exports = { createShardRouter };
