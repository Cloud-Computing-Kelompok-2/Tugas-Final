// Auth Service (CBT Portal v2.1):
// Login pakai shardOf(nim) -> crc32(nim) % 64 -> shard-map -> query tabel students di shard itu,
// lalu terbitkan stateless signed session cookie (cbt.sid) agar user tetap login walau worker mati/berganti.
const bcrypt = require('bcryptjs');
const os = require('node:os');
const { createLoginVerifier } = require('../../shared/login-verifier');
const { createApp, wrap, auth, start } = require('../../shared/common');

const { app, router } = createApp('auth', { mirrorSessionsToShard1: true });
const { verify: verifyPassword } = createLoginVerifier(bcrypt.compare);

app.post('/api/login', wrap(async (req, res) => {
  const { nim, password } = req.body || {};
  if (!nim || !password) return res.status(400).json({ error: 'nim dan password wajib diisi' });

  const cleanNim = String(nim).trim();
  const { bucket, shardId, pool } = router.shardForNim(cleanNim);

  const [rows] = await pool.query(
    'SELECT id, nim, nama, role, password_hash FROM students WHERE nim = ?',
    [cleanNim],
  );
  const user = rows[0];
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return res.status(401).json({ error: 'NIM atau password salah' });
  }

  req.session.issueCookie({
    studentId: user.id,
    nim: user.nim,
    nama: user.nama,
    role: user.role || 'student',
    shard: shardId,
    bucket,
  });

  res.json({
    id: user.id,
    nim: user.nim,
    nama: user.nama,
    role: user.role || 'student',
    shard: shardId,
    bucket,
    worker: process.env.HOSTNAME || os.hostname(),
  });
}));

app.get('/api/me', auth, wrap(async (req, res) => {
  const { shardId, pool } = router.poolOf(req);
  const [r] = await pool.query('SELECT id, nim, nama, role FROM students WHERE id = ?', [req.session.studentId]);
  if (!r[0]) return res.status(401).json({ error: 'unauthorized' });
  res.json({
    ...r[0],
    shard: shardId,
    bucket: req.session.bucket,
    worker: process.env.HOSTNAME || os.hostname(),
  });
}));

app.post('/api/logout', wrap(async (req, res) => {
  req.session.destroy(() => res.json({ status: 'bye' }));
}));

start(app, router, 'auth');
