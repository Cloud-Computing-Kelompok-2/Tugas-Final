'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const usersSeen = new Set();
const savedAnswers = new Map();
const finished = new Set();
let injected429 = false;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    const body = bodyStr ? JSON.parse(bodyStr) : null;
    const send = (code, obj, extraHeaders = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><title>CBT Portal</title></html>');
      return;
    }

    if (req.method === 'POST' && req.url === '/api/login') {
      usersSeen.add(body.nim);
      return send(200, { id: 1, nim: body.nim, nama: 'Test' }, {
        'Set-Cookie': `cbt.sid=${body.nim}; Path=/; HttpOnly`,
      });
    }

    const cookie = String(req.headers.cookie || '');
    const nim = cookie.split('cbt.sid=')[1]?.split(';')[0];
    if (!nim) return send(401, { error: 'unauthorized' });

    if (req.method === 'GET' && req.url === '/api/me') {
      return send(200, { id: 1, nim, nama: 'Test' });
    }
    if (req.method === 'GET' && req.url === '/api/exams') {
      return send(200, [{ id: 1, judul: 'Test Exam', durasi_menit: 30 }]);
    }
    if (req.method === 'POST' && req.url === '/api/sessions/start') {
      if (!savedAnswers.has(nim)) savedAnswers.set(nim, {});
      return send(200, { session_id: Number(nim.replace('LT', '')) });
    }
    if (req.method === 'GET' && req.url === '/api/exams/1/questions') {
      return send(200, [
        { id: 1, teks: 'Q1' },
        { id: 2, teks: 'Q2' },
        { id: 3, teks: 'Q3' },
      ]);
    }
    const ansMatch = req.url.match(/^\/api\/sessions\/(\d+)\/answers$/);
    if (req.method === 'PUT' && ansMatch) {
      if (!injected429) {
        injected429 = true;
        return send(429, { error: 'rate_limited' });
      }
      savedAnswers.get(nim)[String(body.question_id)] = body.pilihan;
      return send(200, { status: 'saved', question_id: body.question_id });
    }
    const sessMatch = req.url.match(/^\/api\/sessions\/(\d+)$/);
    if (req.method === 'GET' && sessMatch) {
      return send(200, {
        session: { id: Number(sessMatch[1]), exam_id: 1, status: finished.has(nim) ? 'finished' : 'ongoing', sisa_detik: 1800 },
        answers: savedAnswers.get(nim) || {},
      });
    }
    const finMatch = req.url.match(/^\/api\/sessions\/(\d+)\/finish$/);
    if (req.method === 'POST' && finMatch) {
      finished.add(nim);
      return send(200, { status: 'finished', benar: 2, total: 3 });
    }
    if (req.method === 'POST' && req.url === '/api/logout') {
      return send(200, { status: 'bye' });
    }
    send(404, { error: 'not_found' });
  });
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  const root = path.resolve(__dirname, '..');
  const tmpOut = path.join(os.tmpdir(), `e2e-contract-${process.pid}-${Date.now()}.json`);
  const child = spawn(process.execPath, [path.join(root, 'loadtest', 'e2e-10000.js')], {
    cwd: root,
    env: {
      ...process.env,
      BASE_URL: `http://127.0.0.1:${port}`,
      USERS: '25',
      CONCURRENCY: '10',
      OUT_FILE: tmpOut,
    },
    encoding: 'utf8',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code) => {
    server.close();
    try {
      assert.equal(code, 0, `e2e-10000.js failed:\n${stdout}\n${stderr}`);
      assert.equal(usersSeen.size, 25);
      assert.equal(finished.size, 25);
      assert.equal(injected429, true);
      const summary = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
      assert.equal(summary.passed, 25);
      assert.equal(summary.failed, 0);
      assert.ok(summary.retries >= 1, 'Expected retry on synthetic 429');
      assert.ok(summary.scenarioLabel && summary.scenarioLabel.includes('concurrency=10'));
      assert.ok(Array.isArray(summary.endpointStats) && summary.endpointStats.length >= 10);
      const autosaveEp = summary.endpointStats.find((e) => e.step === 'autosave');
      assert.ok(autosaveEp, 'Expected autosave endpoint stats');
      assert.equal(autosaveEp.succeeded, 75);
      assert.equal(autosaveEp.finalFailed, 0);
      assert.ok(autosaveEp.transientFailed >= 1, 'Expected transient retry count on autosave');
      console.log('PASS e2e-10000 contract test: 25 synthetic users completed full login->exam->answers->readback->finish->logout with 429 retry & endpointStats.');
    } finally {
      fs.rmSync(tmpOut, { force: true });
    }
  });
});
