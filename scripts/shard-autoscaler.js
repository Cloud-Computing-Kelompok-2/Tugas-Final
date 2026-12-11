#!/usr/bin/env node
'use strict';

// Auto-Scaler Sharding (CBT Portal v2.1 - Praktikum #4)
// Memantau jumlah sesi/jawaban/beban per shard:
// - Saat beban >= ambang scale-out (`SHARD_UP_ROWS` / `SHARD_UP_TPS`), menyalakan `mysql-s4`,
//   memindahkan bucket secara otomatis (3 -> 4 shard), dan memperbarui `shard-map.json`.
// - Saat beban turun (`SHARD_DOWN_ROWS` untuk beberapa sampel), mengosongkan shard terakhir
//   ke shard tersisa secara ACID (4 -> 3 atau 3 -> 2), memperbarui `shard-map.json`, dan mematikan shard ekstra.
//
// Bisa dipakai otomatis (daemon loop) atau uji paksa:
//   node scripts/shard-autoscaler.js --once --action add --shard shard-4 --host mysql-s4
//   node scripts/shard-autoscaler.js --once --action remove --shard shard-4
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function evaluateShardScaling({
  activeCount,
  avgRowsPerShard,
  avgConnsPerShard = 0,
  minShards = 2,
  maxShards = 4,
  upRows = 500,
  downRows = 100,
  upConns = 40,
  idleStreak = 0,
  idleRequired = 4,
}) {
  if ((avgRowsPerShard >= upRows || avgConnsPerShard >= upConns) && activeCount < maxShards) {
    const nextNum = activeCount + 1;
    return {
      decision: 'add',
      targetShard: `shard-${nextNum}`,
      host: `mysql-s${nextNum}`,
      nextIdleStreak: 0,
      reason: `avgRows=${avgRowsPerShard} avgConns=${avgConnsPerShard}`,
    };
  }
  if (avgRowsPerShard <= downRows && avgConnsPerShard < upConns / 2 && activeCount > minShards) {
    const nextStreak = idleStreak + 1;
    if (nextStreak >= idleRequired) {
      return {
        decision: 'remove',
        targetShard: `shard-${activeCount}`,
        host: `mysql-s${activeCount}`,
        nextIdleStreak: 0,
        reason: `idle avgRows=${avgRowsPerShard} streak=${nextStreak}`,
      };
    }
    return { decision: 'none', nextIdleStreak: nextStreak };
  }
  return { decision: 'none', nextIdleStreak: 0 };
}

function execInAuthContainer(inlineJs) {
  const res = spawnSync(
    'docker',
    ['compose', 'exec', '-T', 'auth-service', 'node', '-e', inlineJs],
    { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (res.status !== 0) {
    throw new Error(res.stderr || res.stdout || `docker exec exit ${res.status}`);
  }
  return (res.stdout || '').trim();
}

function ensureShardContainerUp(host) {
  const args = host === 'mysql-s4'
    ? ['compose', '--profile', 'shard4', 'up', '-d', '--wait', 'mysql-s4']
    : ['compose', 'up', '-d', '--wait', host];
  const r = spawnSync('docker', args, { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`Gagal menyalakan container ${host}`);
}

function stopShardContainer(host) {
  const args = host === 'mysql-s4'
    ? ['compose', '--profile', 'shard4', 'stop', 'mysql-s4']
    : ['compose', 'stop', host];
  spawnSync('docker', args, { cwd: ROOT, stdio: 'inherit' });
}

function migrateViaContainer(action, shardId, host) {
  const js = `require('./src/shared/shard-migrator').runMigration({action:${JSON.stringify(action)},shardId:${JSON.stringify(shardId)},host:${JSON.stringify(host)}}).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e);process.exit(1)})`;
  return JSON.parse(execInAuthContainer(js));
}

function fetchShardMetricsFromCluster() {
  const js = `
    const { createShardRouter } = require('./src/shared/shard-router');
    const r = createShardRouter({ user: process.env.DB_USER, password: process.env.DB_PASSWORD });
    (async () => {
      const shards = r.getActiveShards();
      let totalRows = 0, totalConns = 0;
      const detail = {};
      for (const s of shards) {
        const [[cnt]] = await s.pool.query('SELECT COUNT(*) AS n FROM answers');
        const [[tc]] = await s.pool.query("SHOW STATUS LIKE 'Threads_connected'");
        totalRows += Number(cnt.n);
        totalConns += Number(tc.Value || 0);
        detail[s.shardId] = { answers: Number(cnt.n), conns: Number(tc.Value || 0) };
      }
      console.log(JSON.stringify({ activeCount: shards.length, activeIds: shards.map(x=>x.shardId), avgRows: Math.round(totalRows / shards.length), avgConns: Math.round(totalConns / shards.length), detail }));
      await r.end();
    })();
  `;
  return JSON.parse(execInAuthContainer(js));
}

async function main() {
  const args = process.argv.slice(2);
  let once = false;
  let forceAction = '';
  let forceShard = '';
  let forceHost = '';
  const upRows = Number(process.env.SHARD_UP_ROWS || 250);
  const downRows = Number(process.env.SHARD_DOWN_ROWS || 50);
  const upConns = Number(process.env.SHARD_UP_CONNS || 35);
  const minShards = Number(process.env.MIN_SHARDS || 2);
  const maxShards = Number(process.env.MAX_SHARDS || 4);
  const intervalMs = Number(process.env.SHARD_AUTOSCALE_MS || 5000);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--once') once = true;
    else if (args[i] === '--action' && args[i + 1]) forceAction = args[++i];
    else if (args[i] === '--shard' && args[i + 1]) forceShard = args[++i];
    else if (args[i] === '--host' && args[i + 1]) forceHost = args[++i];
  }

  if (once && forceAction) {
    const targetShard = forceShard || 'shard-4';
    const targetHost = forceHost || targetShard.replace('shard-', 'mysql-s');
    if (forceAction === 'add') {
      console.log(`[shard-autoscale] Menambah shard ${targetShard} (${targetHost})...`);
      ensureShardContainerUp(targetHost);
    }
    const res = migrateViaContainer(forceAction, targetShard, targetHost);
    console.log('[shard-autoscale] Hasil migrasi:', JSON.stringify(res, null, 2));
    if (forceAction === 'remove') {
      stopShardContainer(targetHost);
    }
    return;
  }

  let idleStreak = 0;
  while (true) {
    try {
      const m = fetchShardMetricsFromCluster();
      const ev = evaluateShardScaling({
        activeCount: m.activeCount,
        avgRowsPerShard: m.avgRows,
        avgConnsPerShard: m.avgConns,
        minShards,
        maxShards,
        upRows,
        downRows,
        upConns,
        idleStreak,
      });
      idleStreak = ev.nextIdleStreak;
      console.log(`[shard-autoscale ${new Date().toISOString()}] active=${m.activeIds.join(',')} avgAnswers=${m.avgRows} avgConns=${m.avgConns}`);

      if (ev.decision === 'add') {
        console.log(`[shard-autoscale] AUTO SCALE-OUT SHARD -> ${ev.targetShard} (${ev.reason})`);
        ensureShardContainerUp(ev.host);
        const res = migrateViaContainer('add', ev.targetShard, ev.host);
        console.log('[shard-autoscale] Scale-out selesai:', JSON.stringify(res));
      } else if (ev.decision === 'remove') {
        const lastId = m.activeIds[m.activeIds.length - 1];
        const lastHost = lastId.replace('shard-', 'mysql-s');
        console.log(`[shard-autoscale] AUTO SCALE-IN SHARD -> drain ${lastId} (${ev.reason})`);
        const res = migrateViaContainer('remove', lastId, lastHost);
        console.log('[shard-autoscale] Scale-in selesai:', JSON.stringify(res));
        stopShardContainer(lastHost);
      }
    } catch (err) {
      console.error('[shard-autoscale] Poll error:', err.message);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { evaluateShardScaling };
