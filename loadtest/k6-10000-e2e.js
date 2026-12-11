// Grafana k6 End-to-End 10,000-User Test (Full Application Flow).
// Covers: login -> /api/me -> /api/exams -> start -> questions -> answer all 10 questions
//         (with browser-like retry on 429/5xx) -> readback verify -> finish -> logout.
//
// Usage:
//   k6 run loadtest/k6-10000-e2e.js
//   k6 run -e USERS=10000 -e VUS=250 -e BASE_URL=http://localhost:3000 loadtest/k6-10000-e2e.js
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Counter } from 'k6/metrics';
import exec from 'k6/execution';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const USERS = Number(__ENV.USERS || 10000);
const VUS = Number(__ENV.VUS || 250);
const USER_OFFSET = Number(__ENV.USER_OFFSET || 0);
const PASSWORD = __ENV.LOADTEST_PASSWORD || 'password123';
const MAX_RETRIES = Number(__ENV.MAX_RETRIES || 4);

const flowOk = new Rate('e2e_flow_ok');
const loginOk = new Rate('e2e_login_ok');
const autosaveOk = new Rate('e2e_autosave_ok');
const readbackOk = new Rate('e2e_readback_ok');
const finishOk = new Rate('e2e_finish_ok');
const retryCount = new Counter('e2e_retries');

export const options = {
  scenarios: {
    e2e_10000: {
      executor: 'shared-iterations',
      vus: VUS,
      iterations: USERS,
      maxDuration: '30m',
      gracefulStop: '30s',
    },
  },
  thresholds: {
    e2e_flow_ok: ['rate==1'],
    e2e_login_ok: ['rate==1'],
    e2e_autosave_ok: ['rate==1'],
    e2e_readback_ok: ['rate==1'],
    e2e_finish_ok: ['rate==1'],
    http_req_duration: ['p(95)<5000'],
  },
};

const headers = { 'Content-Type': 'application/json' };
const parseJson = (r) => {
  try { return JSON.parse(r.body || 'null'); } catch (_) { return null; }
};

function requestWithRetry(method, path, payload, name) {
  let res;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    res = http.request(
      method,
      BASE + path,
      payload === null ? null : JSON.stringify(payload),
      { headers, timeout: '45s', tags: { name } },
    );
    const retryable = res.status === 0 || res.status === 429 || res.status >= 500;
    if (!retryable) return res;
    if (attempt < MAX_RETRIES) {
      retryCount.add(1);
      sleep(0.12 * (2 ** attempt) + Math.random() * 0.12);
    }
  }
  return res;
}

export default function () {
  const idx = exec.scenario.iterationInTest;
  const nim = 'LT' + String(USER_OFFSET + idx + 1).padStart(4, '0');

  // 1. Login
  const login = requestWithRetry('POST', '/api/login', { nim, password: PASSWORD }, 'login');
  const loggedIn = login.status === 200 && parseJson(login)?.nim === nim;
  loginOk.add(loggedIn);
  if (!loggedIn) {
    flowOk.add(false);
    return;
  }

  // 2. Profile & Exam list
  const me = requestWithRetry('GET', '/api/me', null, 'me');
  const exams = requestWithRetry('GET', '/api/exams', null, 'exams');
  const examList = parseJson(exams);
  if (me.status !== 200 || exams.status !== 200 || !Array.isArray(examList) || !examList.length) {
    flowOk.add(false);
    return;
  }
  const examId = examList[0].id;

  // 3. Start session & fetch questions
  const start = requestWithRetry('POST', '/api/sessions/start', { exam_id: examId }, 'start');
  const sid = parseJson(start)?.session_id;
  const qsRes = requestWithRetry('GET', `/api/exams/${examId}/questions`, null, 'questions');
  const qs = parseJson(qsRes);
  if (start.status !== 200 || !sid || qsRes.status !== 200 || !Array.isArray(qs) || !qs.length) {
    flowOk.add(false);
    return;
  }

  // 4. Answer all questions (autosave PUT per question)
  const expected = {};
  const letters = ['A', 'B', 'C', 'D'];
  let allSaved = true;
  for (let qi = 0; qi < qs.length; qi++) {
    const q = qs[qi];
    const pilihan = letters[(idx + qi) % 4];
    expected[String(q.id)] = pilihan;
    const put = requestWithRetry('PUT', `/api/sessions/${sid}/answers`, { question_id: q.id, pilihan }, 'autosave');
    const saved = put.status === 200 && parseJson(put)?.status === 'saved';
    autosaveOk.add(saved);
    if (!saved) {
      allSaved = false;
      break;
    }
  }
  if (!allSaved) {
    flowOk.add(false);
    return;
  }

  // 5. Readback verify
  const rb = requestWithRetry('GET', `/api/sessions/${sid}`, null, 'readback');
  const rbData = parseJson(rb);
  let rbOk = rb.status === 200 && Boolean(rbData?.answers);
  if (rbOk) {
    for (const q of qs) {
      if (rbData.answers[String(q.id)] !== expected[String(q.id)]) {
        rbOk = false;
        break;
      }
    }
  }
  readbackOk.add(rbOk);
  if (!rbOk) {
    flowOk.add(false);
    return;
  }

  // 6. Finish exam & verify score
  const fin = requestWithRetry('POST', `/api/sessions/${sid}/finish`, {}, 'finish');
  const finData = parseJson(fin);
  const finOk = fin.status === 200 && finData?.status === 'finished' &&
    typeof finData?.benar === 'number' && finData?.total === qs.length;
  finishOk.add(finOk);

  // 7. Logout
  const logout = requestWithRetry('POST', '/api/logout', {}, 'logout');
  const ok = check(logout, { 'logout 200': (r) => r.status === 200 }) && finOk;
  flowOk.add(ok);
}
