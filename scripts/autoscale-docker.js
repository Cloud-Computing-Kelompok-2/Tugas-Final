#!/usr/bin/env node
'use strict';

// Auto-scaler container aplikasi untuk CBT Portal v2.1
// Batas replika: auth 1..2, exam 1..4, session 1..4
// Scale-out: CPU >= 55%; Scale-in: CPU <= 8% (6 sampel berturut-turut, cooldown 300 dtk)
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    files: (process.env.COMPOSE_FILES || 'docker-compose.yml')
      .split(',').map((s) => s.trim()).filter(Boolean),
    intervalMs: Number(process.env.AUTOSCALE_INTERVAL_MS || 10000),
    scaleOutCooldownMs: Number(process.env.SCALE_OUT_COOLDOWN_MS || 25000),
    scaleInCooldownMs: Number(process.env.SCALE_IN_COOLDOWN_MS || 300000),
    cpuUpPct: Number(process.env.CPU_UP_PCT || 55),
    cpuDownPct: Number(process.env.CPU_DOWN_PCT || 8),
    idleSamplesRequired: Number(process.env.IDLE_SAMPLES_REQUIRED || 6),
    memUpPct: Number(process.env.MEM_UP_PCT || 75),
    maxDbConnections: Number(process.env.MAX_DB_CONNECTIONS || 350),
    dryRun: false,
    once: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--files' && argv[i + 1]) opts.files = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--interval-ms' && argv[i + 1]) opts.intervalMs = Number(argv[++i]);
    else if (arg === '--max-conn' && argv[i + 1]) opts.maxDbConnections = Number(argv[++i]);
    else if (arg === '--cpu-up' && argv[i + 1]) opts.cpuUpPct = Number(argv[++i]);
    else if (arg === '--cpu-down' && argv[i + 1]) opts.cpuDownPct = Number(argv[++i]);
    else if (arg === '--idle-samples' && argv[i + 1]) opts.idleSamplesRequired = Number(argv[++i]);
    else if (arg === '--scale-in-cooldown-ms' && argv[i + 1]) opts.scaleInCooldownMs = Number(argv[++i]);
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--once') opts.once = true;
  }
  return opts;
}

const DEFAULT_LIMITS = {
  'auth-service': { min: 1, max: 2, pool: 20, stepUp: 1 },
  'session-service': { min: 1, max: 4, pool: 30, stepUp: 1 },
  'exam-service': { min: 1, max: 4, pool: 15, stepUp: 1 },
};

function parsePercent(raw) {
  const m = String(raw || '').match(/([\d.]+)\s*%/);
  return m ? Number(m[1]) : 0;
}

function parseStatsLines(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      rows.push({ name: obj.Name || '', cpuPct: parsePercent(obj.CPUPerc), memPct: parsePercent(obj.MemPerc) });
    } catch (_) {}
  }
  return rows;
}

function parseComposePs(stdout) {
  const counts = {};
  const byContainerName = {};
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return { counts, byContainerName };

  let items = [];
  if (trimmed.startsWith('[')) {
    try { items = JSON.parse(trimmed); } catch (_) { items = []; }
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { items.push(JSON.parse(line)); } catch (_) {}
    }
  }

  for (const item of items) {
    const svc = item.Service;
    const state = String(item.State || '').toLowerCase();
    if (!svc || (state && state !== 'running')) continue;
    counts[svc] = (counts[svc] || 0) + 1;
    if (item.Name) byContainerName[item.Name] = svc;
  }
  return { counts, byContainerName };
}

function totalProjectedConnections(counts, limits) {
  let total = 0;
  for (const [svc, cfg] of Object.entries(limits)) {
    total += (counts[svc] || 0) * cfg.pool;
  }
  return total;
}

function evaluateScaling({
  currentCounts,
  serviceMetrics,
  nowMs,
  lastScaleOutAt,
  lastScaleInAt,
  idleStreak = {},
  limits = DEFAULT_LIMITS,
  cpuUpPct = 55,
  cpuDownPct = 8,
  idleSamplesRequired = 6,
  memUpPct = 75,
  scaleOutCooldownMs = 25000,
  scaleInCooldownMs = 300000,
  maxDbConnections = 350,
}) {
  const nextCounts = { ...currentCounts };
  const actions = [];

  for (const [svc, cfg] of Object.entries(limits)) {
    const cur = currentCounts[svc] ?? cfg.min;
    const m = serviceMetrics[svc] || { avgCpu: 0, maxCpu: 0, avgMem: 0, samples: 0 };
    if (m.samples === 0) continue;

    const isIdleSample = m.avgCpu <= cpuDownPct && m.avgMem < memUpPct - 20;
    idleStreak[svc] = isIdleSample ? (idleStreak[svc] || 0) + 1 : 0;

    const canScaleOut = nowMs - (lastScaleOutAt[svc] || 0) >= scaleOutCooldownMs;
    const lastAnyScaleAt = Math.max(lastScaleOutAt[svc] || 0, lastScaleInAt[svc] || 0);
    const canScaleIn = nowMs - lastAnyScaleAt >= scaleInCooldownMs;

    const highCpu = m.avgCpu >= cpuUpPct || m.maxCpu >= cpuUpPct + 20;
    const highMem = m.avgMem >= memUpPct;

    if ((highCpu || highMem) && cur < cfg.max && canScaleOut) {
      idleStreak[svc] = 0;
      let target = Math.min(cfg.max, cur + cfg.stepUp);
      while (target > cur) {
        const candidate = { ...nextCounts, [svc]: target };
        if (totalProjectedConnections(candidate, limits) <= maxDbConnections) break;
        target--;
      }
      if (target > cur) {
        nextCounts[svc] = target;
        actions.push({
          service: svc,
          direction: 'out',
          from: cur,
          to: target,
          reason: `avgCpu=${m.avgCpu.toFixed(1)}% maxCpu=${m.maxCpu.toFixed(1)}%`,
        });
      }
    } else if (isIdleSample && idleStreak[svc] >= idleSamplesRequired && cur > cfg.min && canScaleIn) {
      idleStreak[svc] = 0;
      const target = Math.max(cfg.min, cur - 1);
      if (target < cur) {
        nextCounts[svc] = target;
        actions.push({
          service: svc,
          direction: 'in',
          from: cur,
          to: target,
          reason: `idle avgCpu=${m.avgCpu.toFixed(1)}%`,
        });
      }
    }
  }

  return { nextCounts, actions };
}

function composeBaseArgs(files) {
  const args = ['compose'];
  for (const f of files) args.push('-f', f);
  return args;
}

function buildScaleArgs(nextCounts, currentCounts, limits = DEFAULT_LIMITS) {
  const args = [];
  for (const svc of Object.keys(limits)) {
    const count = nextCounts[svc] ?? currentCounts[svc] ?? limits[svc].min;
    args.push('--scale', `${svc}=${count}`);
  }
  return args;
}

function aggregateMetrics(statsRows, byContainerName, limits) {
  const buckets = {};
  for (const svc of Object.keys(limits)) buckets[svc] = [];
  for (const row of statsRows) {
    let svc = byContainerName[row.name];
    if (!svc) {
      for (const candidate of Object.keys(limits)) {
        if (row.name.includes(`-${candidate}-`) || row.name.includes(`_${candidate}_`)) {
          svc = candidate;
          break;
        }
      }
    }
    if (svc && buckets[svc]) buckets[svc].push(row);
  }
  const serviceMetrics = {};
  for (const [svc, items] of Object.entries(buckets)) {
    if (!items.length) {
      serviceMetrics[svc] = { avgCpu: 0, maxCpu: 0, avgMem: 0, samples: 0 };
      continue;
    }
    serviceMetrics[svc] = {
      avgCpu: items.reduce((a, b) => a + b.cpuPct, 0) / items.length,
      maxCpu: items.reduce((a, b) => Math.max(a, b.cpuPct), 0),
      avgMem: items.reduce((a, b) => a + b.memPct, 0) / items.length,
      samples: items.length,
    };
  }
  return serviceMetrics;
}

function detectPoolsFromCompose(files, limits) {
  const resolved = {};
  for (const [k, v] of Object.entries(limits)) resolved[k] = { ...v };
  if (!files.some((f) => f.includes('stress'))) {
    for (const cfg of Object.values(resolved)) cfg.pool = 5;
  }
  return resolved;
}

async function runLoop(opts) {
  const limits = detectPoolsFromCompose(opts.files, DEFAULT_LIMITS);
  const lastScaleOutAt = {};
  const lastScaleInAt = {};
  const idleStreak = {};
  let stopping = false;

  ['SIGINT', 'SIGTERM'].forEach((sig) => process.on(sig, () => { stopping = true; process.exit(0); }));

  console.log('[autoscale] Service bounds:', JSON.stringify(limits));
  while (!stopping) {
    const nowMs = Date.now();
    try {
      const psOut = execFileSync('docker', [...composeBaseArgs(opts.files), 'ps', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', timeout: 20000 });
      const { counts, byContainerName } = parseComposePs(psOut);
      const containerNames = Object.keys(byContainerName).filter((n) => limits[byContainerName[n]]);
      if (containerNames.length > 0) {
        const statsOut = execFileSync('docker', ['stats', '--no-stream', '--format', '{{json .}}', ...containerNames], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
        const serviceMetrics = aggregateMetrics(parseStatsLines(statsOut), byContainerName, limits);
        const { nextCounts, actions } = evaluateScaling({
          currentCounts: counts,
          serviceMetrics,
          nowMs,
          lastScaleOutAt,
          lastScaleInAt,
          idleStreak,
          limits,
          cpuUpPct: opts.cpuUpPct,
          cpuDownPct: opts.cpuDownPct,
          idleSamplesRequired: opts.idleSamplesRequired,
          memUpPct: opts.memUpPct,
          scaleOutCooldownMs: opts.scaleOutCooldownMs,
          scaleInCooldownMs: opts.scaleInCooldownMs,
          maxDbConnections: opts.maxDbConnections,
        });

        const summary = Object.keys(limits)
          .map((s) => `${s}=${counts[s] || 0}(${(serviceMetrics[s]?.avgCpu || 0).toFixed(1)}%cpu)`)
          .join(' | ');
        console.log(`[autoscale ${new Date().toISOString()}] ${summary}`);

        if (actions.length > 0) {
          for (const act of actions) {
            console.log(`[autoscale] SCALE ${act.direction.toUpperCase()} ${act.service}: ${act.from} -> ${act.to} (${act.reason})`);
            if (act.direction === 'out') lastScaleOutAt[act.service] = nowMs;
            else lastScaleInAt[act.service] = nowMs;
          }
          if (!opts.dryRun) {
            const cmdArgs = [
              ...composeBaseArgs(opts.files),
              'up', '-d', '--no-recreate', '--no-deps',
              ...buildScaleArgs(nextCounts, counts, limits),
              ...Object.keys(limits),
            ];
            spawnSync('docker', cmdArgs, { cwd: ROOT, stdio: 'inherit', timeout: 90000 });
          }
        }
      }
    } catch (err) {
      console.error('[autoscale] Error:', err.message);
    }
    if (opts.once) break;
    await new Promise((r) => setTimeout(r, opts.intervalMs));
  }
}

if (require.main === module) {
  runLoop(parseArgs(process.argv.slice(2))).catch((err) => { console.error(err); process.exit(1); });
}

module.exports = {
  DEFAULT_LIMITS,
  parsePercent,
  parseStatsLines,
  parseComposePs,
  totalProjectedConnections,
  buildScaleArgs,
  evaluateScaling,
  aggregateMetrics,
};
