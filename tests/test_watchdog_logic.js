'use strict';

const assert = require('node:assert/strict');
const { createWatchdogState, evaluateWatchdogTick } = require('../src/shared/watchdog');

// 1. Split-brain protection: jika hanya 1 jalur melihat error, jangan failover
let s = createWatchdogState({ failThreshold: 3 });
for (let i = 0; i < 4; i++) {
  const res = evaluateWatchdogTick(s, {
    gatewayDirectOk: true,
    gatewayObserverOk: true,
    shards: {
      'shard-1': { primaryDirectOk: false, primaryObserverOk: true, replicaOk: true },
      'shard-2': { primaryDirectOk: true, primaryObserverOk: true, replicaOk: true },
      'shard-3': { primaryDirectOk: true, primaryObserverOk: true, replicaOk: true },
    },
  });
  s = res.state;
  assert.equal(res.actions.length, 0, 'Single-path failure must NOT trigger failover');
}

// 2. Skenario A: 1 shard (shard-2) gagal 3x pada kedua jalur -> SHARD_FAILOVER (gateway & shard lain tetap)
let actions = [];
for (let i = 0; i < 3; i++) {
  const res = evaluateWatchdogTick(s, {
    gatewayDirectOk: true,
    gatewayObserverOk: true,
    shards: {
      'shard-1': { primaryDirectOk: true, primaryObserverOk: true, replicaOk: true },
      'shard-2': { primaryDirectOk: false, primaryObserverOk: false, replicaOk: true },
      'shard-3': { primaryDirectOk: true, primaryObserverOk: true, replicaOk: true },
    },
  });
  s = res.state;
  actions.push(...res.actions);
}
assert.equal(actions.length, 1);
assert.equal(actions[0].type, 'SHARD_FAILOVER');
assert.equal(actions[0].shardId, 'shard-2');
assert.equal(s.hostMode, 'primary');
assert.equal(s.promotedShards['shard-2'], true);

// 3. Skenario B: Gateway + semua shard gagal 3x -> HOST_FAILOVER + promote shard tersisa + FAILOVER_HOOK
let hostActions = [];
for (let i = 0; i < 3; i++) {
  const res = evaluateWatchdogTick(s, {
    gatewayDirectOk: false,
    gatewayObserverOk: false,
    shards: {
      'shard-1': { primaryDirectOk: false, primaryObserverOk: false, replicaOk: true },
      'shard-2': { primaryDirectOk: false, primaryObserverOk: false, replicaOk: true },
      'shard-3': { primaryDirectOk: false, primaryObserverOk: false, replicaOk: true },
    },
  });
  s = res.state;
  hostActions.push(...res.actions);
}
assert.equal(hostActions.length, 1);
assert.equal(hostActions[0].type, 'HOST_FAILOVER');
assert.equal(hostActions[0].invokeHook, true);
assert.deepEqual(hostActions[0].promoteShards.sort(), ['shard-1', 'shard-3']);
assert.equal(s.hostMode, 'standby');

console.log('PASS watchdog-failover tests (anti split-brain, per-shard failover, host failover).');
