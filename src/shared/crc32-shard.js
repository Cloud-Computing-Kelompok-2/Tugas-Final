'use strict';

// Shard Router Algoritma CRC32 + 64 Virtual Bucket Map (CBT Portal v2.1)
// Alur: shardOf(nim) -> bucket = crc32(nim) % 64 -> shard-map (bucket -> shardId -> host)
// Perubahan jumlah shard (tambah/kurangi) atau failover hanya memindahkan sebagian bucket
// di shard-map tanpa harus hash ulang seluruh data peserta.
const fs = require('node:fs');
const path = require('node:path');

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(input) {
  const buf = Buffer.from(String(input), 'utf8');
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const BUCKET_COUNT = 64;

function bucketOf(nim) {
  return crc32(String(nim).trim()) % BUCKET_COUNT;
}

function defaultShardsFromEnv() {
  if (process.env.SHARDS_JSON) {
    return JSON.parse(process.env.SHARDS_JSON);
  }
  const dbName = process.env.DB_NAME || 'cbt_portal';
  const s1Host = process.env.SHARD1_HOST || process.env.DB_HOST || 'mysql-s1';
  const s2Host = process.env.SHARD2_HOST || 'mysql-s2';
  const s3Host = process.env.SHARD3_HOST || 'mysql-s3';
  return {
    'shard-1': {
      host: s1Host,
      port: Number(process.env.SHARD1_PORT || process.env.DB_PORT || 3306),
      database: process.env.SHARD1_DB || dbName,
      replicaHost: process.env.SHARD1_REPLICA_HOST || 'mysql-s1-standby',
      status: 'active',
      autoIncOffset: 1,
    },
    'shard-2': {
      host: s2Host,
      port: Number(process.env.SHARD2_PORT || process.env.DB_PORT || 3306),
      database: process.env.SHARD2_DB || dbName,
      replicaHost: process.env.SHARD2_REPLICA_HOST || 'mysql-s2-standby',
      status: 'active',
      autoIncOffset: 2,
    },
    'shard-3': {
      host: s3Host,
      port: Number(process.env.SHARD3_PORT || process.env.DB_PORT || 3306),
      database: process.env.SHARD3_DB || dbName,
      replicaHost: process.env.SHARD3_REPLICA_HOST || 'mysql-s3-standby',
      status: 'active',
      autoIncOffset: 3,
    },
  };
}

function createDefaultShardMap(shards = defaultShardsFromEnv()) {
  const activeIds = Object.keys(shards).filter((id) => shards[id].status !== 'removed');
  if (!activeIds.length) throw new Error('Minimal harus ada 1 shard aktif');
  const buckets = new Array(BUCKET_COUNT);
  for (let b = 0; b < BUCKET_COUNT; b++) {
    buckets[b] = activeIds[b % activeIds.length];
  }
  return {
    version: 1,
    bucketCount: BUCKET_COUNT,
    updatedAt: new Date().toISOString(),
    shards,
    buckets,
  };
}

function loadShardMap(mapPath) {
  if (mapPath && fs.existsSync(mapPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
      if (parsed && Array.isArray(parsed.buckets) && parsed.buckets.length === BUCKET_COUNT && parsed.shards) {
        return parsed;
      }
    } catch (_) {
      // Fallback to default on transient read race
    }
  }
  return createDefaultShardMap();
}

function saveShardMapAtomic(mapPath, map) {
  fs.mkdirSync(path.dirname(mapPath), { recursive: true });
  const tmp = `${mapPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
  fs.renameSync(tmp, mapPath);
}

function shardOf(nim, map) {
  const bucket = bucketOf(nim);
  const shardId = map.buckets[bucket] || Object.keys(map.shards)[0];
  return {
    bucket,
    shardId,
    shard: map.shards[shardId],
  };
}

function activeShardIds(map) {
  return Object.keys(map.shards).filter((id) => map.shards[id] && map.shards[id].status === 'active');
}

// Rencanakan penambahan shard baru dengan memindahkan sepertiga/seperempat bucket secara merata.
function planAddShard(map, newShardId, newShardCfg) {
  const next = JSON.parse(JSON.stringify(map));
  next.shards[newShardId] = { ...newShardCfg, status: 'active' };
  const active = activeShardIds(next);
  const targetShare = Math.floor(BUCKET_COUNT / active.length);
  const existingBuckets = [];
  for (const id of active) {
    if (id === newShardId) continue;
    const owned = [];
    for (let b = 0; b < BUCKET_COUNT; b++) {
      if (next.buckets[b] === id) owned.push(b);
    }
    existingBuckets.push({ id, owned });
  }

  const movedBuckets = [];
  let round = 0;
  while (movedBuckets.length < targetShare) {
    let progressed = false;
    for (const src of existingBuckets) {
      if (movedBuckets.length >= targetShare) break;
      if (src.owned.length > targetShare) {
        const b = src.owned.pop();
        next.buckets[b] = newShardId;
        movedBuckets.push({ bucket: b, fromShard: src.id, toShard: newShardId });
        progressed = true;
      }
    }
    if (!progressed || ++round > BUCKET_COUNT) break;
  }

  next.version = (map.version || 1) + 1;
  next.updatedAt = new Date().toISOString();
  return { nextMap: next, movedBuckets };
}

// Rencanakan pengurangan shard (drain) dengan memindahkan seluruh bucketnya ke shard aktif tersisa.
function planRemoveShard(map, targetShardId) {
  const remaining = activeShardIds(map).filter((id) => id !== targetShardId);
  if (!remaining.length) {
    throw new Error('Tidak dapat menghapus shard terakhir.');
  }
  const next = JSON.parse(JSON.stringify(map));
  const movedBuckets = [];
  let rr = 0;
  for (let b = 0; b < BUCKET_COUNT; b++) {
    if (next.buckets[b] === targetShardId) {
      const toShard = remaining[rr++ % remaining.length];
      next.buckets[b] = toShard;
      movedBuckets.push({ bucket: b, fromShard: targetShardId, toShard });
    }
  }
  if (next.shards[targetShardId]) {
    next.shards[targetShardId].status = 'removed';
  }
  next.version = (map.version || 1) + 1;
  next.updatedAt = new Date().toISOString();
  return { nextMap: next, movedBuckets };
}

module.exports = {
  BUCKET_COUNT,
  crc32,
  bucketOf,
  defaultShardsFromEnv,
  createDefaultShardMap,
  loadShardMap,
  saveShardMapAtomic,
  shardOf,
  activeShardIds,
  planAddShard,
  planRemoveShard,
};
