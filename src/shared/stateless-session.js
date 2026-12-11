'use strict';

// Stateless Signed Session Cookie Middleware (HMAC-SHA256).
// Memastikan peserta tetap login tanpa logout meskipun worker backend dimatikan
// dan diganti oleh worker baru atau berpindah ke server standby (PC 2), selama
// SESSION_SECRET sama di seluruh replika dan host.
const crypto = require('node:crypto');

const COOKIE_NAME = 'cbt.sid';
const DEFAULT_TTL_MS = 8 * 3600 * 1000;

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch (_) {
      out[k] = v;
    }
  }
  return out;
}

function signToken(payload, secret, ttlMs = DEFAULT_TTL_MS) {
  const data = {
    ...payload,
    sid: payload.sid || crypto.randomUUID(),
    exp: Date.now() + ttlMs,
  };
  const body = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return { token: `${body}.${sig}`, data };
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  const actual = Buffer.from(sig, 'base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

function createStatelessSessionMiddleware({
  secret,
  cookieName = COOKIE_NAME,
  ttlMs = DEFAULT_TTL_MS,
  secure = false,
  shard1PoolFn = null,
} = {}) {
  if (!secret) throw new Error('SESSION_SECRET wajib diisi untuk stateless session');

  return function statelessSession(req, res, next) {
    const cookies = parseCookies(req.headers.cookie);
    const decoded = verifyToken(cookies[cookieName], secret);
    req.session = decoded ? { ...decoded } : {};

    req.session.save = (cb = () => {}) => cb(null);
    req.session.issueCookie = (payload) => {
      const { token, data } = signToken(payload, secret, ttlMs);
      req.session = { ...req.session, ...data };
      const parts = [
        `${cookieName}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${Math.floor(ttlMs / 1000)}`,
      ];
      if (secure) parts.push('Secure');
      res.setHeader('Set-Cookie', parts.join('; '));

      // Sinkronisasi best-effort ke tabel `sessions` di Shard 1 (sesuai PDF) untuk audit pengawas
      if (shard1PoolFn) {
        try {
          const p = shard1PoolFn();
          if (p) {
            const expires = Math.floor(data.exp / 1000);
            p.query(
              'INSERT INTO sessions (session_id, expires, data) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE expires = VALUES(expires), data = VALUES(data)',
              [data.sid, expires, JSON.stringify(data)],
            ).catch(() => {});
          }
        } catch (_) { /* non-blocking */ }
      }
      return data;
    };

    req.session.destroy = (cb = () => {}) => {
      const oldSid = req.session && req.session.sid;
      req.session = {};
      const parts = [
        `${cookieName}=`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        'Max-Age=0',
      ];
      if (secure) parts.push('Secure');
      res.setHeader('Set-Cookie', parts.join('; '));
      if (oldSid && shard1PoolFn) {
        try {
          const p = shard1PoolFn();
          if (p) p.query('DELETE FROM sessions WHERE session_id = ?', [oldSid]).catch(() => {});
        } catch (_) { /* non-blocking */ }
      }
      cb(null);
    };

    next();
  };
}

module.exports = {
  COOKIE_NAME,
  parseCookies,
  signToken,
  verifyToken,
  createStatelessSessionMiddleware,
};
