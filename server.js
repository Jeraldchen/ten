// Ten — a tiny TikTok for ten friends.
// Express + Node's built-in SQLite (node:sqlite) + multer for video uploads.
const express = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const INVITE_CODE = process.env.INVITE_CODE || 'ten-friends';
const MAX_USERS = 10;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const SESSION_DAYS = 30;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- Database ----------
const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'ten.db'));
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS likes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, video_id)
  );
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ---------- Passwords (scrypt, no extra dependency) ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

// ---------- Sessions ----------
function parseCookies(header = '') {
  return Object.fromEntries(
    header.split(';').map(c => c.trim().split('=')).filter(p => p[0])
      .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])
  );
}
function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)')
    .run(token, userId, expires.toISOString());
  res.setHeader('Set-Cookie',
    `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Expires=${expires.toUTCString()}`);
}
function loadUser(req, _res, next) {
  const token = parseCookies(req.headers.cookie).sid;
  req.user = null;
  if (token) {
    const row = db.prepare(`
      SELECT u.id, u.username, u.bio FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?`).get(token, new Date().toISOString());
    if (row) { req.user = row; req.token = token; }
  }
  next();
}
function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in' });
  next();
}

// ---------- App ----------
const app = express();
app.use(express.json());
app.use(loadUser);
app.use(express.static(path.join(__dirname, 'public')));
// Videos are private to the ten members: only logged-in users can stream them.
app.use('/uploads', requireAuth, express.static(UPLOAD_DIR));

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

// ----- Auth -----
app.post('/api/register', (req, res) => {
  const { username = '', password = '', invite = '' } = req.body || {};
  if (invite !== INVITE_CODE) return res.status(403).json({ error: 'Wrong invite code' });
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'Username: 3–20 letters, numbers or _' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM users').get();
  if (n >= MAX_USERS) return res.status(403).json({ error: `Ten is full — all ${MAX_USERS} spots are taken` });
  try {
    const r = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
      .run(username, hashPassword(password));
    createSession(res, Number(r.lastInsertRowid));
    res.json({ id: Number(r.lastInsertRowid), username });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'Username taken' });
    throw e;
  }
});

app.post('/api/login', (req, res) => {
  const { username = '', password = '' } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!u || !verifyPassword(password, u.password_hash))
    return res.status(401).json({ error: 'Wrong username or password' });
  createSession(res, u.id);
  res.json({ id: u.id, username: u.username });
});

app.post('/api/logout', (req, res) => {
  if (req.token) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM users').get();
  res.json({ user: req.user, members: n, maxMembers: MAX_USERS });
});

// ----- Videos -----
const VIDEO_SELECT = `
  SELECT v.id, v.caption, v.filename, v.created_at, v.user_id, u.username,
    (SELECT COUNT(*) FROM likes l WHERE l.video_id = v.id) AS likes,
    (SELECT COUNT(*) FROM comments c WHERE c.video_id = v.id) AS comments,
    EXISTS(SELECT 1 FROM likes l WHERE l.video_id = v.id AND l.user_id = ?) AS liked
  FROM videos v JOIN users u ON u.id = v.user_id`;
const shapeVideo = v => ({ ...v, liked: !!v.liked, url: `/uploads/${v.filename}` });

app.get('/api/videos', requireAuth, (req, res) => {
  const rows = req.query.user
    ? db.prepare(`${VIDEO_SELECT} WHERE u.username = ? ORDER BY v.id DESC`).all(req.user.id, req.query.user)
    : db.prepare(`${VIDEO_SELECT} ORDER BY v.id DESC`).all(req.user.id);
  res.json(rows.map(shapeVideo));
});

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      const ext = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' }[file.mimetype];
      cb(null, crypto.randomBytes(12).toString('hex') + ext);
    },
  }),
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (_req, file, cb) =>
    cb(null, ['video/mp4', 'video/webm', 'video/quicktime'].includes(file.mimetype)),
});

app.post('/api/videos', requireAuth, upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Please choose an MP4, WebM or MOV video' });
  const caption = String(req.body.caption || '').slice(0, 300);
  const r = db.prepare('INSERT INTO videos (user_id, filename, caption) VALUES (?, ?, ?)')
    .run(req.user.id, req.file.filename, caption);
  res.json(shapeVideo(db.prepare(`${VIDEO_SELECT} WHERE v.id = ?`).get(req.user.id, Number(r.lastInsertRowid))));
});

function ownVideo(req, res) {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!v) { res.status(404).json({ error: 'Video not found' }); return null; }
  if (v.user_id !== req.user.id) { res.status(403).json({ error: 'Not your video' }); return null; }
  return v;
}

app.patch('/api/videos/:id', requireAuth, (req, res) => {
  const v = ownVideo(req, res); if (!v) return;
  const caption = String(req.body.caption ?? '').slice(0, 300);
  db.prepare('UPDATE videos SET caption = ? WHERE id = ?').run(caption, v.id);
  res.json(shapeVideo(db.prepare(`${VIDEO_SELECT} WHERE v.id = ?`).get(req.user.id, v.id)));
});

app.delete('/api/videos/:id', requireAuth, (req, res) => {
  const v = ownVideo(req, res); if (!v) return;
  db.prepare('DELETE FROM videos WHERE id = ?').run(v.id);
  fs.rm(path.join(UPLOAD_DIR, v.filename), { force: true }, () => {});
  res.json({ ok: true });
});

// ----- Likes -----
function videoExists(id) { return !!db.prepare('SELECT 1 FROM videos WHERE id = ?').get(id); }
app.post('/api/videos/:id/like', requireAuth, (req, res) => {
  if (!videoExists(req.params.id)) return res.status(404).json({ error: 'Video not found' });
  db.prepare('INSERT OR IGNORE INTO likes (user_id, video_id) VALUES (?, ?)').run(req.user.id, req.params.id);
  res.json(db.prepare('SELECT COUNT(*) AS likes FROM likes WHERE video_id = ?').get(req.params.id));
});
app.delete('/api/videos/:id/like', requireAuth, (req, res) => {
  db.prepare('DELETE FROM likes WHERE user_id = ? AND video_id = ?').run(req.user.id, req.params.id);
  res.json(db.prepare('SELECT COUNT(*) AS likes FROM likes WHERE video_id = ?').get(req.params.id));
});

// ----- Comments -----
const COMMENT_SELECT = `SELECT c.id, c.body, c.created_at, c.user_id, u.username
  FROM comments c JOIN users u ON u.id = c.user_id`;
app.get('/api/videos/:id/comments', requireAuth, (req, res) => {
  res.json(db.prepare(`${COMMENT_SELECT} WHERE c.video_id = ? ORDER BY c.id`).all(req.params.id));
});
app.post('/api/videos/:id/comments', requireAuth, (req, res) => {
  const body = String(req.body.body || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'Comment is empty' });
  if (!videoExists(req.params.id)) return res.status(404).json({ error: 'Video not found' });
  const r = db.prepare('INSERT INTO comments (video_id, user_id, body) VALUES (?, ?, ?)')
    .run(req.params.id, req.user.id, body);
  res.json(db.prepare(`${COMMENT_SELECT} WHERE c.id = ?`).get(Number(r.lastInsertRowid)));
});
function ownComment(req, res) {
  const c = db.prepare('SELECT * FROM comments WHERE id = ?').get(req.params.id);
  if (!c) { res.status(404).json({ error: 'Comment not found' }); return null; }
  if (c.user_id !== req.user.id) { res.status(403).json({ error: 'Not your comment' }); return null; }
  return c;
}
app.patch('/api/comments/:id', requireAuth, (req, res) => {
  const c = ownComment(req, res); if (!c) return;
  const body = String(req.body.body || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'Comment is empty' });
  db.prepare('UPDATE comments SET body = ? WHERE id = ?').run(body, c.id);
  res.json(db.prepare(`${COMMENT_SELECT} WHERE c.id = ?`).get(c.id));
});
app.delete('/api/comments/:id', requireAuth, (req, res) => {
  const c = ownComment(req, res); if (!c) return;
  db.prepare('DELETE FROM comments WHERE id = ?').run(c.id);
  res.json({ ok: true });
});

// ----- Profile -----
app.get('/api/users', requireAuth, (_req, res) => {
  res.json(db.prepare(`SELECT u.id, u.username, u.bio,
      (SELECT COUNT(*) FROM videos v WHERE v.user_id = u.id) AS videos
    FROM users u ORDER BY u.id`).all());
});
app.patch('/api/me', requireAuth, (req, res) => {
  const bio = String(req.body.bio ?? '').slice(0, 160);
  db.prepare('UPDATE users SET bio = ? WHERE id = ?').run(bio, req.user.id);
  res.json({ ...req.user, bio });
});
app.delete('/api/me', requireAuth, (req, res) => {
  const files = db.prepare('SELECT filename FROM videos WHERE user_id = ?').all(req.user.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(req.user.id); // cascades to everything
  files.forEach(f => fs.rm(path.join(UPLOAD_DIR, f.filename), { force: true }, () => {}));
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// Errors (e.g. file too large) come back as JSON
app.use((err, _req, res, _next) => {
  const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 500;
  res.status(status).json({ error: status === 413 ? 'Video is over 100 MB' : 'Something went wrong' });
  if (status === 500) console.error(err);
});

app.listen(PORT, () => {
  console.log(`Ten is running at http://localhost:${PORT}`);
  console.log(`Invite code: ${INVITE_CODE === 'ten-friends' ? 'ten-friends (default — set INVITE_CODE to change)' : '(set via INVITE_CODE)'}`);
});
