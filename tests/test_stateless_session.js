'use strict';

const assert = require('node:assert/strict');
const { createStatelessSessionMiddleware } = require('../src/shared/stateless-session');

const SECRET = 'stateless_test_secret_min_32_chars_long_v21';

// Simulasi 2 worker terpisah (Worker 1 saat login, Worker 5 setelah Worker 1 & 2 dimatikan)
const worker1Mw = createStatelessSessionMiddleware({ secret: SECRET });
const worker5Mw = createStatelessSessionMiddleware({ secret: SECRET });

let issuedCookieHeader = '';
const resLogin = {
  setHeader(k, v) {
    if (k.toLowerCase() === 'set-cookie') issuedCookieHeader = String(v).split(';')[0];
  },
};
const reqLogin = { headers: {} };
worker1Mw(reqLogin, resLogin, () => {
  reqLogin.session.issueCookie({
    studentId: 101,
    nim: '2024001',
    nama: 'Siswa Dummy 1',
    role: 'student',
    shard: 'shard-2',
    bucket: 19,
  });
});

assert.ok(issuedCookieHeader.startsWith('cbt.sid='), 'Login must issue cbt.sid cookie');

// Kirim cookie dari Worker 1 ke Worker 5 (yang tidak pernah menyimpan memori sesi Worker 1)
const reqOnWorker5 = { headers: { cookie: issuedCookieHeader } };
const resOnWorker5 = { setHeader() {} };
worker5Mw(reqOnWorker5, resOnWorker5, () => {});
assert.equal(reqOnWorker5.session.studentId, 101);
assert.equal(reqOnWorker5.session.nim, '2024001');
assert.equal(reqOnWorker5.session.shard, 'shard-2');

// Cookie yang dimodifikasi (tampered) wajib ditolak
const tampered = issuedCookieHeader.slice(0, -4) + 'AAAA';
const reqTampered = { headers: { cookie: tampered } };
worker5Mw(reqTampered, { setHeader() {} }, () => {});
assert.equal(reqTampered.session.studentId, undefined);

// Logout menghapus cookie
let logoutHeader = '';
worker5Mw(reqOnWorker5, {
  setHeader(k, v) { if (k.toLowerCase() === 'set-cookie') logoutHeader = v; },
}, () => {
  reqOnWorker5.session.destroy(() => {});
});
assert.ok(logoutHeader.includes('Max-Age=0'));

console.log('PASS stateless-session tests (cross-worker login survival, tamper rejection, logout).');
