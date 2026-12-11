'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  BUCKET_COUNT,
  crc32,
  bucketOf,
  createDefaultShardMap,
  loadShardMap,
  saveShardMapAtomic,
  shardOf,
  activeShardIds,
  planAddShard,
  planRemoveShard,
} = require('../src/shared/crc32-shard');
const { evaluateShardScaling } = require('../scripts/shard-autoscaler');

// 1. CRC32 & 64-bucket initial distribution
const map3 = createDefaultShardMap();
assert.equal(map3.buckets.length, BUCKET_COUNT);
assert.deepEqual(activeShardIds(map3), ['shard-1', 'shard-2', 'shard-3']);

const counts = { 'shard-1': 0, 'shard-2': 0, 'shard-3': 0 };
for (let i = 1; i <= 300; i++) {
  const nim = 'LT' + String(i).padStart(4, '0');
  const b = bucketOf(nim);
  assert.ok(b >= 0 && b < 64);
  assert.equal(b, crc32(nim) % 64);
  const res = shardOf(nim, map3);
  counts[res.shardId]++;
}
assert.ok(counts['shard-1'] > 60 && counts['shard-2'] > 60 && counts['shard-3'] > 60, 'Students must spread evenly across 3 shards');

// 2. Plan add shard (3 -> 4) moves ~16 buckets cleanly without touching all buckets
const { nextMap: map4, movedBuckets: movedAdd } = planAddShard(map3, 'shard-4', { host: 'mysql-s4', port: 3306, database: 'cbt_portal' });
assert.deepEqual(activeShardIds(map4), ['shard-1', 'shard-2', 'shard-3', 'shard-4']);
assert.equal(movedAdd.length, 16);
assert.equal(map4.buckets.filter((x) => x === 'shard-4').length, 16);

// 3. Plan remove shard (4 -> 3) moves ONLY shard-4's 16 buckets back to shard-1..3
const { nextMap: mapBack, movedBuckets: movedRem } = planRemoveShard(map4, 'shard-4');
assert.deepEqual(activeShardIds(mapBack), ['shard-1', 'shard-2', 'shard-3']);
assert.equal(movedRem.length, 16);
assert.equal(mapBack.buckets.filter((x) => x === 'shard-4').length, 0);

// 4. Atomic save & load
const tmpMap = path.join(os.tmpdir(), `shard-map-test-${process.pid}.json`);
try {
  saveShardMapAtomic(tmpMap, map4);
  const loaded = loadShardMap(tmpMap);
  assert.equal(loaded.version, map4.version);
  assert.equal(loaded.buckets.filter((x) => x === 'shard-4').length, 16);
} finally {
  fs.rmSync(tmpMap, { force: true });
}

// 5. Auto-scale sharding decisions (add & remove)
const addEv = evaluateShardScaling({ activeCount: 3, avgRowsPerShard: 600, avgConnsPerShard: 10, upRows: 500, maxShards: 4 });
assert.equal(addEv.decision, 'add');
assert.equal(addEv.targetShard, 'shard-4');

let streak = 0;
let remEv = null;
for (let i = 0; i < 4; i++) {
  remEv = evaluateShardScaling({ activeCount: 4, avgRowsPerShard: 20, avgConnsPerShard: 5, downRows: 100, minShards: 2, idleStreak: streak, idleRequired: 4 });
  streak = remEv.nextIdleStreak;
}
assert.equal(remEv.decision, 'remove');
assert.equal(remEv.targetShard, 'shard-4');

console.log('PASS crc32-sharding & auto-shard scaling tests.');
