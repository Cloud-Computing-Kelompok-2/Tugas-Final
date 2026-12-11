#!/usr/bin/env node
'use strict';

/**
 * Full End-to-End Load & Functional Verification Test for 10,000 Distinct Students (LT0001..LT10000).
 * Exercises the complete application flow matching `public/index.html`:
 *   1. GET / (SPA check)
 *   2. POST /api/login
 *   3. GET /api/me
 *   4. GET /api/exams
 *   5. POST /api/sessions/start
 *   6. GET /api/exams/:id/questions & GET /api/sessions/:sid
 *   7. PUT /api/sessions/:sid/answers for EVERY question (with browser-like retry on 429/5xx)
 *   8. GET /api/sessions/:sid (MySQL readback verification of all answers)
 *   9. POST /api/sessions/:sid/finish (score verification: status=finished, benar, total)
 *  10. POST /api/logout
 *  (Optional WITH_CDN=1: GET /api/assets/list & GET /static/images/banner.svg)
 *
 * Usage:
 *   node loadtest/e2e-10000.js
 *   USERS=10000 CONCURRENCY=300 BASE_URL=http://127.0.0.1:3000 node loadtest/e2e-10000.js
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const BASE = new URL(process.env.BASE_URL || 'http://127.0.0.1:3000');
const USERS = Number(process.env.USERS || 10000);
const USER_OFFSET = Number(process.env.USER_OFFSET || 0);
const CONCURRENCY = Number(process.env.CONCURRENCY || 250);
const TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 60000);
const MAX_RETRIES = Number(process.env.MAX_RETRIES || 8);
const RAMP_MS = Number(process.env.RAMP_MS || 10000);
const THINK_MS = Number(process.env.THINK_MS || 0);
const WITH_CDN = process.env.WITH_CDN === '1';
const PASSWORD = process.env.LOADTEST_PASSWORD || 'password123';
const OUT_FILE = process.env.OUT_FILE || '';
const formatIntId = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const SCENARIO_LABEL = process.env.SCENARIO_LABEL || (
  USERS === 1000
    ? `1.000 alur login -> soal -> autosave -> finish (concurrency=${CONCURRENCY})`
    : `${formatIntId(USERS)} iterasi E2E (concurrency=${CONCURRENCY})`
);

const STEP_ENDPOINTS = {
  spa: { label: 'GET / (SPA)', stage: '1. SPA' },
  login: { label: 'POST /api/login', stage: '2. Login' },
  me: { label: 'GET /api/me', stage: '3. Profil' },
  exams: { label: 'GET /api/exams', stage: '4. Daftar Ujian' },
  assets: { label: 'GET /api/assets/list', stage: '4b. CDN Manifest' },
  cdn_static: { label: 'GET /static/images/banner.svg', stage: '4c. CDN Asset' },
  start: { label: 'POST /api/sessions/start', stage: '5. Mulai Sesi' },
  questions: { label: 'GET /api/exams/:id/questions', stage: '6. Soal' },
  session_get: { label: 'GET /api/sessions/:id', stage: '6b. Status Sesi' },
  autosave: { label: 'PUT /api/sessions/:id/answers', stage: '7. Autosave' },
  readback: { label: 'GET /api/sessions/:id (readback)', stage: '8. Verifikasi Jawaban' },
  finish: { label: 'POST /api/sessions/:id/finish', stage: '9. Finish & Skor' },
  logout: { label: 'POST /api/logout', stage: '10. Logout' },
};

if (!['http:', 'https:'].includes(BASE.protocol)) {
  throw new Error('BASE_URL must use http:// or https://');
}
if (!['localhost', '127.0.0.1', '::1'].includes(BASE.hostname) && process.env.ALLOW_REMOTE_TEST !== '1') {
  throw new Error('Only local targets allowed by default; set ALLOW_REMOTE_TEST=1 for staging.');
}
if (!Number.isInteger(USERS) || USERS < 1 || USERS > 100000) {
  throw new Error('USERS must be an integer between 1 and 100000');
}
if (!Number.isInteger(CONCURRENCY) || CONCURRENCY < 1 || CONCURRENCY > 5000) {
  throw new Error('CONCURRENCY must be an integer between 1 and 5000');
}

const isHttps = BASE.protocol === 'https:';
const transport = isHttps ? https : http;
const agent = new transport.Agent({
  keepAlive: true,
  maxSockets: Math.max(CONCURRENCY * 2, 64),
  maxTotalSockets: Math.max(CONCURRENCY * 2, 64),
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rawRequest(method, uri, payload, cookie) {
  const start = performance.now();
  const data = payload === null || payload === undefined ? null : JSON.stringify(payload);
  const headers = {};
  if (data !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(data);
  }
  if (cookie) headers.Cookie = cookie;

  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve({ ...val, latencyMs: +(performance.now() - start).toFixed(2) });
    };

    const req = transport.request(new URL(uri, BASE), { method, headers, agent, timeout: TIMEOUT_MS }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes > 2 * 1024 * 1024) {
          req.destroy(new Error('Response body > 2MiB'));
          return;
        }
        chunks.push(c);
      });
      res.on('error', (err) => finish({ status: 0, error: err.message, body: null, raw: '', setCookies: [] }));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(raw); } catch (_) { body = null; }
        finish({
          status: res.statusCode,
          body,
          raw,
          setCookies: res.headers['set-cookie'] || [],
        });
      });
    });

    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', (err) => finish({ status: 0, error: err.message, body: null, raw: '', setCookies: [] }));
    if (data !== null) req.write(data);
    req.end();
  });
}

async function requestWithRetry(stepName, method, uri, payload, cookie, stats) {
  let last;
  const ep = stats.endpointCounters[stepName];
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = await rawRequest(method, uri, payload, cookie);
    stats.totalRequests++;
    const statusKey = String(res.status || 'transport_error');
    stats.statusCounts[statusKey] = (stats.statusCounts[statusKey] || 0) + 1;
    stats.stepLatencies[stepName].push(res.latencyMs);

    last = res;
    const retryable = res.status === 0 || res.status === 429 || res.status >= 500;
    const isHttpOk = res.status > 0 && res.status < 400;
    if (ep) {
      ep.attempts++;
      ep.statusCounts[statusKey] = (ep.statusCounts[statusKey] || 0) + 1;
      if (isHttpOk) {
        ep.succeeded++;
      } else if (retryable && attempt < MAX_RETRIES) {
        ep.transientFailed++;
      } else {
        ep.finalFailed++;
      }
    }
    if (stats.recordSample) {
      stats.recordSample({
        latencyMs: res.latencyMs,
        isError: res.status === 0 || res.status >= 400,
        isRetry: retryable && attempt < MAX_RETRIES,
      });
    }
    if (!retryable) return res;
    if (attempt < MAX_RETRIES) {
      stats.retries++;
      const backoff = Math.min(4000, 150 * 2 ** attempt + Math.random() * 150);
      await sleep(backoff);
    }
  }
  return last;
}

function summarizeDurations(arr) {
  if (!arr.length) return { count: 0, avgMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
  const sorted = [...arr].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
  return {
    count: sorted.length,
    avgMs: +(sum / sorted.length).toFixed(2),
    p50Ms: pct(0.50),
    p95Ms: pct(0.95),
    p99Ms: pct(0.99),
    maxMs: sorted[sorted.length - 1],
  };
}

async function runStudentFlow(index, stats) {
  const nim = 'LT' + String(USER_OFFSET + index + 1).padStart(4, '0');

  // 1. Login
  const login = await requestWithRetry('login', 'POST', '/api/login', { nim, password: PASSWORD }, null, stats);
  if (login.status !== 200 || !login.body?.id) {
    return { nim, ok: false, failedStep: 'login', status: login.status, error: login.error || login.body?.error };
  }
  const cookie = login.setCookies.find((c) => c.startsWith('cbt.sid='))?.split(';', 1)[0];
  if (!cookie) {
    return { nim, ok: false, failedStep: 'cookie', status: login.status, error: 'missing cbt.sid cookie' };
  }

  // 2. Session profile (/api/me)
  const me = await requestWithRetry('me', 'GET', '/api/me', null, cookie, stats);
  if (me.status !== 200 || me.body?.nim !== nim) {
    return { nim, ok: false, failedStep: 'me', status: me.status, error: me.error || me.body?.error };
  }

  // 3. List exams (/api/exams)
  const exams = await requestWithRetry('exams', 'GET', '/api/exams', null, cookie, stats);
  if (exams.status !== 200 || !Array.isArray(exams.body) || !exams.body.length) {
    return { nim, ok: false, failedStep: 'exams', status: exams.status, error: exams.error || exams.body?.error };
  }
  const examId = exams.body[0].id;

  // 4. Optional CDN / asset check
  if (WITH_CDN) {
    const assets = await requestWithRetry('assets', 'GET', '/api/assets/list', null, cookie, stats);
    if (assets.status !== 200) {
      return { nim, ok: false, failedStep: 'assets_list', status: assets.status, error: assets.error || assets.body?.error };
    }
    const staticAsset = await requestWithRetry('cdn_static', 'GET', '/static/images/banner.svg', null, null, stats);
    if (staticAsset.status !== 200) {
      return { nim, ok: false, failedStep: 'cdn_static', status: staticAsset.status, error: staticAsset.error };
    }
  }

  // 5. Start exam session
  const started = await requestWithRetry('start', 'POST', '/api/sessions/start', { exam_id: examId }, cookie, stats);
  const sid = started.body?.session_id;
  if (started.status !== 200 || !sid) {
    return { nim, ok: false, failedStep: 'session_start', status: started.status, error: started.error || started.body?.error };
  }

  // 6. Load questions & current session state
  const [qsRes, sessRes] = await Promise.all([
    requestWithRetry('questions', 'GET', `/api/exams/${examId}/questions`, null, cookie, stats),
    requestWithRetry('session_get', 'GET', `/api/sessions/${sid}`, null, cookie, stats),
  ]);
  if (qsRes.status !== 200 || !Array.isArray(qsRes.body) || !qsRes.body.length) {
    return { nim, ok: false, failedStep: 'questions', status: qsRes.status, error: qsRes.error || qsRes.body?.error };
  }
  if (sessRes.status !== 200 || !sessRes.body?.session) {
    return { nim, ok: false, failedStep: 'session_get', status: sessRes.status, error: sessRes.error || sessRes.body?.error };
  }
  if (sessRes.body.session.status !== 'ongoing' || sessRes.body.session.sisa_detik <= 0) {
    return {
      nim,
      ok: false,
      failedStep: 'session_preflight',
      status: sessRes.status,
      error: `session status=${sessRes.body.session.status}, sisa=${sessRes.body.session.sisa_detik}s (run npm run reset:loadtest first)`,
    };
  }

  // 7. Answer ALL questions sequentially (like a student clicking A/B/C/D and autosaving)
  const expectedAnswers = {};
  const letters = ['A', 'B', 'C', 'D'];
  for (let qi = 0; qi < qsRes.body.length; qi++) {
    const q = qsRes.body[qi];
    const pilihan = letters[(index + qi) % 4];
    expectedAnswers[String(q.id)] = pilihan;
    const put = await requestWithRetry(
      'autosave',
      'PUT',
      `/api/sessions/${sid}/answers`,
      { question_id: q.id, pilihan },
      cookie,
      stats,
    );
    if (put.status !== 200 || put.body?.status !== 'saved') {
      return {
        nim,
        ok: false,
        failedStep: `autosave_q${q.id}`,
        status: put.status,
        error: put.error || put.body?.error,
      };
    }
    if (THINK_MS > 0) await sleep(THINK_MS);
  }

  // 8. Readback verification from MySQL
  const readback = await requestWithRetry('readback', 'GET', `/api/sessions/${sid}`, null, cookie, stats);
  if (readback.status !== 200 || !readback.body?.answers) {
    return { nim, ok: false, failedStep: 'readback', status: readback.status, error: readback.error || readback.body?.error };
  }
  for (const [qid, expected] of Object.entries(expectedAnswers)) {
    if (readback.body.answers[qid] !== expected) {
      return {
        nim,
        ok: false,
        failedStep: 'readback_mismatch',
        status: 200,
        error: `q=${qid} expected=${expected} got=${readback.body.answers[qid]}`,
      };
    }
  }

  // 9. Finish exam and verify grading result
  const finish = await requestWithRetry('finish', 'POST', `/api/sessions/${sid}/finish`, {}, cookie, stats);
  if (
    finish.status !== 200 ||
    finish.body?.status !== 'finished' ||
    typeof finish.body?.benar !== 'number' ||
    finish.body?.total !== qsRes.body.length
  ) {
    return { nim, ok: false, failedStep: 'finish', status: finish.status, error: finish.error || finish.body?.error };
  }

  // 10. Logout
  const logout = await requestWithRetry('logout', 'POST', '/api/logout', {}, cookie, stats);
  if (logout.status !== 200) {
    return { nim, ok: false, failedStep: 'logout', status: logout.status, error: logout.error || logout.body?.error };
  }

  return { nim, ok: true, benar: finish.body.benar, total: finish.body.total };
}

async function main() {
  const stats = {
    totalRequests: 0,
    retries: 0,
    statusCounts: {},
    stepLatencies: {},
    endpointCounters: {},
  };
  for (const step of Object.keys(STEP_ENDPOINTS)) {
    stats.stepLatencies[step] = [];
    stats.endpointCounters[step] = { attempts: 0, succeeded: 0, transientFailed: 0, finalFailed: 0, statusCounts: {} };
  }

  console.log(`[e2e-10000] Scenario=${SCENARIO_LABEL}`);
  console.log(`[e2e-10000] Target=${BASE.href} | Users=${USERS} | Concurrency=${CONCURRENCY} | WithCDN=${WITH_CDN}`);

  // Preflight: verify gateway & SPA are reachable
  const spa = await rawRequest('GET', '/', null, null);
  stats.stepLatencies.spa.push(spa.latencyMs);
  const spaStatusKey = String(spa.status || 'transport_error');
  stats.endpointCounters.spa.attempts++;
  stats.endpointCounters.spa.statusCounts[spaStatusKey] = (stats.endpointCounters.spa.statusCounts[spaStatusKey] || 0) + 1;
  if (spa.status === 200) {
    stats.endpointCounters.spa.succeeded++;
  } else {
    stats.endpointCounters.spa.finalFailed++;
  }
  if (spa.status !== 200 || !spa.raw.includes('CBT')) {
    throw new Error(`Gateway/SPA preflight failed: HTTP ${spa.status} ${spa.error || ''}`);
  }

  const startedAt = performance.now();
  const bucketMs = 5000;
  const buckets = new Map();
  const getBucket = (tMs) => {
    const idx = Math.max(0, Math.floor((tMs - startedAt) / bucketMs));
    let b = buckets.get(idx);
    if (!b) {
      b = { sec: idx * (bucketMs / 1000), requests: 0, errors: 0, retries: 0, usersCompleted: 0, latencies: [] };
      buckets.set(idx, b);
    }
    return b;
  };
  stats.recordSample = ({ latencyMs, isError, isRetry }) => {
    const b = getBucket(performance.now());
    b.requests++;
    if (isError) b.errors++;
    if (isRetry) b.retries++;
    b.latencies.push(latencyMs);
  };
  const results = new Array(USERS);
  let cursor = 0;
  let completed = 0;
  let passed = 0;

  const progressTimer = setInterval(() => {
    const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(1);
    const rate = completed > 0 ? (completed / Math.max(0.1, (performance.now() - startedAt) / 1000)).toFixed(1) : '0.0';
    console.log(`[e2e-10000] Progress: ${completed}/${USERS} done (${passed} passed, ${completed - passed} failed) | ${rate} users/s | ${elapsedSec}s`);
  }, 5000);

  await Promise.all(Array.from({ length: Math.min(USERS, CONCURRENCY) }, async (_, workerId) => {
    if (RAMP_MS > 0 && CONCURRENCY > 1) {
      await sleep(Math.floor((workerId / CONCURRENCY) * RAMP_MS));
    }
    while (true) {
      const idx = cursor++;
      if (idx >= USERS) break;
      let res;
      try {
        res = await runStudentFlow(idx, stats);
      } catch (err) {
        res = { nim: 'LT' + String(USER_OFFSET + idx + 1).padStart(4, '0'), ok: false, failedStep: 'exception', error: err.message };
      }
      results[idx] = res;
      completed++;
      if (res.ok) passed++;
      getBucket(performance.now()).usersCompleted++;
    }
  }));

  clearInterval(progressTimer);
  const elapsedSeconds = +((performance.now() - startedAt) / 1000).toFixed(2);
  const failed = results.filter((r) => !r.ok);

  const latencySummary = {};
  const endpointStats = [];
  for (const [step, arr] of Object.entries(stats.stepLatencies)) {
    if (!arr.length) continue;
    const dur = summarizeDurations(arr);
    latencySummary[step] = dur;
    const c = stats.endpointCounters[step];
    const meta = STEP_ENDPOINTS[step] || { label: step, stage: step };
    const finalTotal = c.succeeded + c.finalFailed;
    endpointStats.push({
      step,
      stage: meta.stage,
      endpoint: meta.label,
      attempts: c.attempts,
      succeeded: c.succeeded,
      transientFailed: c.transientFailed,
      finalFailed: c.finalFailed,
      finalSuccessPct: finalTotal ? +((100 * c.succeeded) / finalTotal).toFixed(2) : 0,
      attemptSuccessPct: c.attempts ? +((100 * c.succeeded) / c.attempts).toFixed(2) : 0,
      statusCounts: c.statusCounts,
      avgMs: dur.avgMs,
      p50Ms: dur.p50Ms,
      p95Ms: dur.p95Ms,
      p99Ms: dur.p99Ms,
      maxMs: dur.maxMs,
    });
  }

  const timeline = Array.from(buckets.keys())
    .sort((a, b) => a - b)
    .map((k) => {
      const b = buckets.get(k);
      const dur = summarizeDurations(b.latencies);
      return {
        sec: b.sec,
        requests: b.requests,
        rps: +(b.requests / (bucketMs / 1000)).toFixed(2),
        usersCompleted: b.usersCompleted,
        avgMs: dur.avgMs || 0,
        p95Ms: dur.p95Ms || 0,
        p99Ms: dur.p99Ms || 0,
        errors: b.errors,
        errorPct: b.requests ? +((100 * b.errors) / b.requests).toFixed(2) : 0,
        retries: b.retries,
      };
    });

  const report = {
    scenarioLabel: SCENARIO_LABEL,
    target: BASE.href,
    users: USERS,
    concurrency: CONCURRENCY,
    withCdn: WITH_CDN,
    passed,
    failed: failed.length,
    elapsedSeconds,
    throughputUsersPerSec: +(USERS / Math.max(0.01, elapsedSeconds)).toFixed(2),
    throughputRps: +(stats.totalRequests / Math.max(0.01, elapsedSeconds)).toFixed(2),
    totalHttpRequests: stats.totalRequests,
    retries: stats.retries,
    statusCounts: stats.statusCounts,
    latencySummary,
    endpointStats,
    timeline,
    failedSamples: failed.slice(0, 50),
    generatedAt: new Date().toISOString(),
  };

  const outDir = path.join(__dirname, 'results');
  const outFile = OUT_FILE ? path.resolve(OUT_FILE) : path.join(outDir, `e2e-${USERS}-summary.json`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

  console.log(`\n[e2e-10000] Scenario: ${SCENARIO_LABEL}`);
  console.log(`[e2e-10000] COMPLETED in ${elapsedSeconds}s`);
  console.log(`[e2e-10000] Passed: ${passed}/${USERS} | Failed: ${failed.length} | Retries: ${stats.retries}`);
  console.log('[e2e-10000] HTTP Status Breakdown:', stats.statusCounts);
  console.log('[e2e-10000] Per-Endpoint Success/Failure:');
  for (const ep of endpointStats) {
    console.log(
      `  - ${ep.endpoint.padEnd(32)} | attempts=${ep.attempts} ok=${ep.succeeded} retry=${ep.transientFailed} fail=${ep.finalFailed} (${ep.finalSuccessPct}%) | avg=${ep.avgMs}ms p95=${ep.p95Ms}ms`,
    );
  }
  console.log('[e2e-10000] Report saved to:', outFile);

  if (failed.length > 0) {
    console.error('[e2e-10000] First 10 failures:', failed.slice(0, 10));
    process.exitCode = 1;
  }
  agent.destroy();
}

main().catch((err) => {
  console.error('[e2e-10000] Fatal:', err.message);
  process.exitCode = 1;
  agent.destroy();
});
