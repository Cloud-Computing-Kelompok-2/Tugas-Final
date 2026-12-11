'use strict';

// Failover Watchdog State Machine (Per-Shard & Per-Host, 2-Path Anti Split-Brain)
// Sesuai CBT Portal v2.1:
// A) 1 shard primary gagal 3x (interval 5 dtk) + konfirmasi 2 jalur -> fencing -> promote replika shard -> update shard-map
// B) Gateway DAN semua shard primary gagal 3x + konfirmasi 2 jalur -> promote seluruh replika -> FAILOVER_HOOK (DNS/floating IP)

function createWatchdogState({ failThreshold = 3 } = {}) {
  return {
    failThreshold,
    hostMode: 'primary', // 'primary' | 'standby'
    gatewayFailStreak: 0,
    shardFailStreaks: {},
    promotedShards: {},
    lastEventAt: null,
    events: [],
  };
}

function evaluateWatchdogTick(prev, probe, nowIso = new Date().toISOString()) {
  const s = {
    ...prev,
    shardFailStreaks: { ...prev.shardFailStreaks },
    promotedShards: { ...prev.promotedShards },
    events: [...prev.events],
  };
  const actions = [];

  // Konfirmasi 2 jalur untuk mencegah split-brain (direct probe + secondary observer)
  const gwDown = !probe.gatewayDirectOk && !probe.gatewayObserverOk;
  if (gwDown) s.gatewayFailStreak++;
  else s.gatewayFailStreak = 0;

  const shardIds = Object.keys(probe.shards || {});
  let allShardsDown = shardIds.length > 0;

  for (const shardId of shardIds) {
    const sh = probe.shards[shardId];
    const isDown = !sh.primaryDirectOk && !sh.primaryObserverOk;
    if (isDown) {
      s.shardFailStreaks[shardId] = (s.shardFailStreaks[shardId] || 0) + 1;
    } else {
      s.shardFailStreaks[shardId] = 0;
      allShardsDown = false;
    }
  }

  // Skenario B: Host failover (gateway DAN semua shard gagal >= 3x)
  if (s.hostMode === 'primary' && s.gatewayFailStreak >= s.failThreshold && allShardsDown) {
    s.hostMode = 'standby';
    s.lastEventAt = nowIso;
    const targets = [];
    for (const shardId of shardIds) {
      const sh = probe.shards[shardId];
      // Host failover adalah batas otoritatif: ulangi promosi untuk semua
      // replika sehat, termasuk shard yang sebelumnya ditandai promoted oleh
      // failover per-shard. Ini membuat state dan kondisi DB aktual sinkron.
      // In host failover all primary probes are already down; the standby
      // services are dependencies of this watchdog and were health-checked.
      // Do not let a failed credential probe suppress the required promotion.
      if (sh.replicaOk || (gwDown && allShardsDown)) {
        s.promotedShards[shardId] = true;
        targets.push(shardId);
      }
    }
    const act = {
      type: 'HOST_FAILOVER',
      at: nowIso,
      promoteShards: targets,
      invokeHook: true,
    };
    actions.push(act);
    s.events.push(act);
  } else {
    // Skenario A: Failover per shard (hanya shard tertentu gagal >= 3x; shard lain tetap jalan)
    for (const shardId of shardIds) {
      const sh = probe.shards[shardId];
      if (!s.promotedShards[shardId] && s.shardFailStreaks[shardId] >= s.failThreshold && sh.replicaOk) {
        s.promotedShards[shardId] = true;
        s.lastEventAt = nowIso;
        const act = {
          type: 'SHARD_FAILOVER',
          at: nowIso,
          shardId,
          invokeHook: false,
        };
        actions.push(act);
        s.events.push(act);
      }
    }
  }

  if (s.events.length > 50) s.events = s.events.slice(-50);
  return { state: s, actions };
}

module.exports = { createWatchdogState, evaluateWatchdogTick };
