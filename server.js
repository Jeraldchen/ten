// Ten — a tiny TikTok for ten friends.
//
// Runs two ways with the same code:
//   • Locally:   SQLite file (ten.db) + videos saved to ./uploads
//   • On Vercel: Turso (hosted SQLite) + Vercel Blob for videos
// The mode is picked from environment variables (see README).
const express = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const path = require('node:path');
const fs = require('node:fs');
const { createClient } = require('@libsql/client');
const { del: deleteBlob, head: headBlob, issueSignedToken, presignUrl } = require('@vercel/blob');
const { handleUploadPresigned } = require('@vercel/blob/client');

// Starting invite code. Once the admin changes it in the app, the new code is
// stored in the database and takes priority over this. The public default
// 'ten-friends' is only used for local development: in production (on Vercel
// or with NODE_ENV=production) there is no default, and joining stays closed
// until INVITE_CODE is set or the admin saves a code in the app.
const IS_PRODUCTION = !!process.env.VERCEL || process.env.NODE_ENV === 'production';
const DEV_INVITE_CODE = 'ten-friends';
const INVITE_CODE = (process.env.INVITE_CODE || '').trim() || (IS_PRODUCTION ? '' : DEV_INVITE_CODE);
// The member with this username is the admin (case-insensitive). Unset = no admin.
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
const MAX_USERS = 10;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];
const SESSION_DAYS = 30;
// Vercel Blob is used when the project has a Blob store connected. New stores
// authenticate with BLOB_STORE_ID + Vercel's OIDC token; older ones with a
// read-write token. The SDK handles either.
const USE_BLOB = !!(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN);
const BLOB_ACCESS = process.env.BLOB_ACCESS === 'public' ? 'public' : 'private';
const VIEW_LINK_HOURS = 6;
const UPLOAD_DIR = path.join(__dirname, 'uploads');

// ---------- Database ----------
const db = createClient(process.env.TURSO_DATABASE_URL
  ? { url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN }
  : { url: 'file:' + (process.env.DB_PATH || path.join(__dirname, 'ten.db')) });

const all = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const get = async (sql, args = []) => (await all(sql, args))[0];
const run = (sql, args = []) => db.execute({ sql, args });

// Create tables once per server start. Deletes are done explicitly in code
// (not ON DELETE CASCADE) because hosted SQLite doesn't keep the foreign-key
// setting between requests.
const ready = db.batch([
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    filename TEXT NOT NULL,           -- local file name, or full Blob URL
    caption TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS likes (
    user_id INTEGER NOT NULL,
    video_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, video_id))`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
], 'write');

// ---------- Passwords (scrypt, no extra dependency) ----------
// Stored as "<salt hex>:<hash hex>". The async scrypt runs off the main thread,
// so a burst of logins doesn't freeze the server.
const scrypt = promisify(crypto.scrypt);
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(String(pw), salt, 64)).toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  const [saltHex = '', hashHex = ''] = String(stored).split(':');
  const expected = Buffer.from(hashHex, 'hex');
  const hash = await scrypt(String(pw), Buffer.from(saltHex, 'hex'), 64);
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}
// Checked when the username doesn't exist, so unknown and real usernames take
// the same time to reject and logins don't reveal who is a member.
const dummyHash = hashPassword(crypto.randomBytes(16).toString('hex'));

// Constant-time string comparison (hashing first makes the lengths equal).
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

// ---------- Rate limiting (in memory) ----------
// Counts attempts per key in a fixed window. Memory is per process, so on
// Vercel each running instance keeps its own counts: best effort, not a
// global limit.
function rateLimiter({ max, windowMs }) {
  const hits = new Map(); // key -> { count, resetAt }
  return {
    // Records an attempt. Returns seconds to wait if over the limit, else 0.
    hit(key) {
      const now = Date.now();
      if (hits.size > 10000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
      let entry = hits.get(key);
      if (!entry || entry.resetAt <= now) hits.set(key, entry = { count: 0, resetAt: now + windowMs });
      entry.count++;
      return entry.count > max ? Math.ceil((entry.resetAt - now) / 1000) : 0;
    },
    reset(key) { hits.delete(key); },
  };
}
const MINUTE = 60 * 1000;
const loginByIp = rateLimiter({ max: 30, windowMs: 15 * MINUTE });
const loginByUser = rateLimiter({ max: 10, windowMs: 15 * MINUTE });
const registerByIp = rateLimiter({ max: 10, windowMs: 60 * MINUTE });
const registerByUser = rateLimiter({ max: 10, windowMs: 60 * MINUTE });
// Checks the limiters in order (per-IP first) and sends a 429 at the first one
// that is over its limit, without counting the attempt in the later ones (so a
// blocked IP can't keep filling memory with new usernames). Returns true when
// the request was rejected.
function tooMany(res, checks) {
  for (const [limiter, key] of checks) {
    const wait = limiter.hit(key);
    if (!wait) continue;
    res.setHeader('Retry-After', String(wait));
    res.status(429).json({ error: `Too many attempts. Please wait ${Math.ceil(wait / 60)} min and try again.` });
    return true;
  }
  return false;
}
const userKey = name => String(name).trim().toLowerCase().slice(0, 64);

// ---------- Sessions ----------
// A cookie with bad %-escapes must not crash the request: keep the raw value
// (it simply won't match any session).
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };
function parseCookies(header = '') {
  return Object.fromEntries(
    header.split(';').map(c => c.trim().split('=')).filter(p => p[0])
      .map(([k, ...v]) => [k, safeDecode(v.join('='))]));
}
const isHttps = req => req.secure || req.headers['x-forwarded-proto'] === 'https';
async function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  await run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
    [token, userId, expires.toISOString()]);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Expires=${expires.toUTCString()}${isHttps(req) ? '; Secure' : ''}`);
}
function clearSession(res) {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}
function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in' });
  next();
}
const isAdmin = user => !!(user && ADMIN_USERNAME && user.username.toLowerCase() === ADMIN_USERNAME);
function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in' });
  if (!isAdmin(req.user)) return res.status(403).json({ error: 'Admins only' });
  next();
}
// Express 4 doesn't catch errors from async handlers; this forwards them.
const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- Media storage ----------
// videos.filename holds either a local file name ("abc.mp4") or, on Vercel,
// "blob:<pathname>" for a file in the private Blob store.
const BLOB_PREFIX = 'blob:';

// Private Blob files can only be played through signed links. We get one
// read token from Vercel per few hours and sign each video's link locally.
let readTokenPromise = null;
async function readToken() {
  const current = readTokenPromise && await readTokenPromise.catch(() => null);
  if (current && current.validUntil - Date.now() > 60 * 60 * 1000) return current;
  readTokenPromise = issueSignedToken({
    pathname: '*', operations: ['get', 'head'], validUntil: Date.now() + VIEW_LINK_HOURS * 3600 * 1000,
  });
  return readTokenPromise;
}
async function mediaUrl(filename) {
  if (!filename.startsWith(BLOB_PREFIX)) return `/uploads/${filename}`;
  const token = await readToken();
  const { presignedUrl } = await presignUrl(token, {
    operation: 'get', pathname: filename.slice(BLOB_PREFIX.length), access: BLOB_ACCESS, validUntil: token.validUntil,
  });
  return presignedUrl;
}
async function removeMedia(filename) {
  try {
    if (filename.startsWith(BLOB_PREFIX)) await deleteBlob(filename.slice(BLOB_PREFIX.length));
    else await fs.promises.rm(path.join(UPLOAD_DIR, filename), { force: true });
  } catch (e) { console.error('Could not delete media', filename, e.message); }
}
// Uploads must go to videos/<your user id>/<random id>.<ext>, so people can't
// write into (or attach) someone else's files.
const isOwnBlobPath = (pathname, userId) =>
  typeof pathname === 'string' && new RegExp(`^videos/${userId}/[A-Za-z0-9-]{16,64}\\.(mp4|webm|mov)$`).test(pathname);

// ---------- App ----------
const app = express();
// On Vercel, requests come through Vercel's proxy, which sets X-Forwarded-For
// to the real client IP; trust that one hop so req.ip is the visitor's address.
// Locally there is no proxy, so the header is ignored (it could be faked).
if (process.env.VERCEL) app.set('trust proxy', 1);
app.use(express.json());
app.use(h(async (req, _res, next) => {
  await ready;
  req.user = null;
  const token = parseCookies(req.headers.cookie).sid;
  if (token) {
    const row = await get(`SELECT u.id, u.username, u.bio FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?`, [token, new Date().toISOString()]);
    if (row) { req.user = { id: Number(row.id), username: row.username, bio: row.bio }; req.token = token; }
  }
  next();
}));
app.use(express.static(path.join(__dirname, 'public')));
if (!USE_BLOB) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  // Local mode: only logged-in members can stream videos.
  app.use('/uploads', requireAuth, express.static(UPLOAD_DIR));
}

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const USERNAME_HINT = 'Username: 3–20 letters, numbers or _';

// The current invite code, or '' if none is set (production without
// INVITE_CODE and no code saved by the admin), which means joining is closed.
async function getInviteCode() {
  const row = await get("SELECT value FROM settings WHERE key = 'invite_code'");
  return (row && row.value) || INVITE_CODE;
}

// Removes a member and everything they made: videos (and their files), likes,
// comments, and sessions. Frees their seat.
async function deleteUser(id) {
  const files = await all('SELECT filename FROM videos WHERE user_id = ?', [id]);
  const mine = 'SELECT id FROM videos WHERE user_id = ?';
  await db.batch([
    { sql: `DELETE FROM likes WHERE user_id = ? OR video_id IN (${mine})`, args: [id, id] },
    { sql: `DELETE FROM comments WHERE user_id = ? OR video_id IN (${mine})`, args: [id, id] },
    { sql: 'DELETE FROM videos WHERE user_id = ?', args: [id] },
    { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [id] },
    { sql: 'DELETE FROM users WHERE id = ?', args: [id] },
  ], 'write');
  await Promise.all(files.map(f => removeMedia(f.filename)));
}

app.get('/api/config', (_req, res) => res.json({ blob: USE_BLOB, blobAccess: BLOB_ACCESS, maxVideoBytes: MAX_VIDEO_BYTES }));

// ----- Auth -----
app.post('/api/register', h(async (req, res) => {
  const { username = '', password = '', invite = '' } = req.body || {};
  if (tooMany(res, [[registerByIp, req.ip], [registerByUser, userKey(username)]])) return;
  const code = await getInviteCode();
  if (!code) return res.status(403).json({ error: 'Joining is closed: the invite code hasn’t been set up yet. Ask the admin.' });
  if (!safeEqual(String(invite).trim(), code)) return res.status(403).json({ error: 'Wrong invite code' });
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) return res.status(400).json({ error: USERNAME_HINT });
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  // Admin rights come from the name, so only the very first member may sign up
  // with ADMIN_USERNAME (the owner on a fresh install). After that the admin
  // must be an existing account, or anyone with the invite could claim it.
  if (ADMIN_USERNAME && username.toLowerCase() === ADMIN_USERNAME) {
    const { n } = await get('SELECT COUNT(*) AS n FROM users');
    if (Number(n) > 0) return res.status(400).json({ error: 'That name is reserved for the admin' });
  }
  try {
    // Check the cap and insert in one statement, so parallel sign-ups can't
    // all see "9 members" and each get in.
    const r = await run(`INSERT INTO users (username, password_hash)
      SELECT ?, ? WHERE (SELECT COUNT(*) FROM users) < ?`, [username, await hashPassword(password), MAX_USERS]);
    if (!r.rowsAffected) return res.status(403).json({ error: `Ten is full — all ${MAX_USERS} spots are taken` });
    const id = Number(r.lastInsertRowid);
    await createSession(req, res, id);
    res.json({ id, username });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'Username taken' });
    throw e;
  }
}));

app.post('/api/login', h(async (req, res) => {
  const { username = '', password = '' } = req.body || {};
  const key = userKey(username);
  if (tooMany(res, [[loginByIp, req.ip], [loginByUser, key]])) return;
  const u = await get('SELECT * FROM users WHERE username = ?', [String(username)]);
  // Always run scrypt, even for unknown usernames, so timing reveals nothing.
  const ok = await verifyPassword(password, u ? u.password_hash : await dummyHash);
  if (!u || !ok) return res.status(401).json({ error: 'Wrong username or password' });
  loginByUser.reset(key);
  await createSession(req, res, Number(u.id));
  res.json({ id: Number(u.id), username: u.username });
}));

app.post('/api/logout', h(async (req, res) => {
  if (req.token) await run('DELETE FROM sessions WHERE token = ?', [req.token]);
  clearSession(res);
  res.json({ ok: true });
}));

app.get('/api/me', h(async (req, res) => {
  const { n } = await get('SELECT COUNT(*) AS n FROM users');
  res.json({ user: req.user && { ...req.user, isAdmin: isAdmin(req.user) }, members: Number(n), maxMembers: MAX_USERS });
}));

// ----- Videos -----
const VIDEO_SELECT = `
  SELECT v.id, v.caption, v.filename, v.created_at, v.user_id, u.username,
    (SELECT COUNT(*) FROM likes l WHERE l.video_id = v.id) AS likes,
    (SELECT COUNT(*) FROM comments c WHERE c.video_id = v.id) AS comments,
    EXISTS(SELECT 1 FROM likes l WHERE l.video_id = v.id AND l.user_id = ?) AS liked
  FROM videos v JOIN users u ON u.id = v.user_id`;
const shapeVideo = async v => ({
  id: Number(v.id), caption: v.caption, created_at: v.created_at, user_id: Number(v.user_id),
  username: v.username, likes: Number(v.likes), comments: Number(v.comments),
  liked: !!Number(v.liked), url: await mediaUrl(v.filename),
});
const getVideo = async (viewerId, id) => shapeVideo(await get(`${VIDEO_SELECT} WHERE v.id = ?`, [viewerId, id]));

app.get('/api/videos', requireAuth, h(async (req, res) => {
  // ?user=a&user=b (or ?user[x]=1) parses to a non-string; reject it rather than crash.
  if (req.query.user !== undefined && typeof req.query.user !== 'string') return res.status(400).json({ error: 'Invalid user' });
  const rows = req.query.user
    ? await all(`${VIDEO_SELECT} WHERE u.username = ? ORDER BY v.id DESC`, [req.user.id, req.query.user])
    : await all(`${VIDEO_SELECT} ORDER BY v.id DESC`, [req.user.id]);
  res.json(await Promise.all(rows.map(shapeVideo)));
}));

// Vercel mode, step 1: the browser asks for a short-lived upload link, then
// sends the video straight to Vercel Blob (Vercel functions can't receive big files).
app.post('/api/blob-upload', requireAuth, h(async (req, res) => {
  if (!USE_BLOB) return res.status(404).json({ error: 'Blob uploads are not enabled' });
  if (req.body?.type !== 'blob.generate-presigned-url' || !isOwnBlobPath(req.body.payload?.pathname, req.user.id))
    return res.status(400).json({ error: 'Invalid upload path' });
  const limits = { allowedContentTypes: VIDEO_TYPES, maximumSizeInBytes: MAX_VIDEO_BYTES };
  const result = await handleUploadPresigned({
    body: req.body,
    request: req,
    webhookPublicKey: process.env.BLOB_WEBHOOK_PUBLIC_KEY || 'unused', // only needed for upload callbacks, which we don't use
    getSignedToken: async pathname => ({
      token: await issueSignedToken({ pathname, operations: ['put'], validUntil: Date.now() + 3600 * 1000, ...limits }),
      urlOptions: limits,
    }),
  });
  res.json(result);
}));

// Local mode: the video file comes to this server and is saved to ./uploads.
// (Only set up when Blob is off: multer creates the folder immediately, and
// Vercel's file system is read-only.)
const localUpload = USE_BLOB ? null : multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      const ext = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' }[file.mimetype];
      cb(null, crypto.randomBytes(12).toString('hex') + ext);
    },
  }),
  limits: { fileSize: MAX_VIDEO_BYTES },
  fileFilter: (_req, file, cb) => cb(null, VIDEO_TYPES.includes(file.mimetype)),
});

app.post('/api/videos', requireAuth, (req, res, next) =>
  req.is('multipart/form-data') && !USE_BLOB ? localUpload.single('video')(req, res, next) : next(),
h(async (req, res) => {
  let filename;
  if (USE_BLOB) {
    // Vercel mode, step 2: save the post, pointing at the uploaded Blob file.
    const pathname = req.body?.pathname;
    if (!isOwnBlobPath(pathname, req.user.id)) return res.status(400).json({ error: 'Upload the video first' });
    try { await headBlob(pathname); } catch { return res.status(400).json({ error: 'Upload the video first' }); }
    filename = BLOB_PREFIX + pathname;
  } else {
    if (!req.file) return res.status(400).json({ error: 'Please choose an MP4, WebM or MOV video' });
    filename = req.file.filename;
  }
  const caption = String(req.body.caption || '').slice(0, 300);
  const r = await run('INSERT INTO videos (user_id, filename, caption) VALUES (?, ?, ?)', [req.user.id, filename, caption]);
  res.json(await getVideo(req.user.id, Number(r.lastInsertRowid)));
}));

// The owner can change their own video; with allowAdmin, the admin can too
// (used for removing posts — the admin can delete but not rewrite captions).
async function ownVideo(req, res, { allowAdmin = false } = {}) {
  const v = await get('SELECT * FROM videos WHERE id = ?', [req.params.id]);
  if (!v) { res.status(404).json({ error: 'Video not found' }); return null; }
  if (Number(v.user_id) !== req.user.id && !(allowAdmin && isAdmin(req.user))) {
    res.status(403).json({ error: 'Not your video' }); return null;
  }
  return v;
}

app.patch('/api/videos/:id', requireAuth, h(async (req, res) => {
  const v = await ownVideo(req, res); if (!v) return;
  const caption = String(req.body.caption ?? '').slice(0, 300);
  await run('UPDATE videos SET caption = ? WHERE id = ?', [caption, v.id]);
  res.json(await getVideo(req.user.id, v.id));
}));

app.delete('/api/videos/:id', requireAuth, h(async (req, res) => {
  const v = await ownVideo(req, res, { allowAdmin: true }); if (!v) return;
  await db.batch([
    { sql: 'DELETE FROM likes WHERE video_id = ?', args: [v.id] },
    { sql: 'DELETE FROM comments WHERE video_id = ?', args: [v.id] },
    { sql: 'DELETE FROM videos WHERE id = ?', args: [v.id] },
  ], 'write');
  await removeMedia(v.filename);
  res.json({ ok: true });
}));

// ----- Likes -----
const videoExists = async id => !!(await get('SELECT 1 FROM videos WHERE id = ?', [id]));
const likeCount = async id => ({ likes: Number((await get('SELECT COUNT(*) AS n FROM likes WHERE video_id = ?', [id])).n) });
app.post('/api/videos/:id/like', requireAuth, h(async (req, res) => {
  if (!await videoExists(req.params.id)) return res.status(404).json({ error: 'Video not found' });
  await run('INSERT OR IGNORE INTO likes (user_id, video_id) VALUES (?, ?)', [req.user.id, req.params.id]);
  res.json(await likeCount(req.params.id));
}));
app.delete('/api/videos/:id/like', requireAuth, h(async (req, res) => {
  await run('DELETE FROM likes WHERE user_id = ? AND video_id = ?', [req.user.id, req.params.id]);
  res.json(await likeCount(req.params.id));
}));

// ----- Comments -----
const COMMENT_SELECT = `SELECT c.id, c.body, c.created_at, c.user_id, u.username
  FROM comments c JOIN users u ON u.id = c.user_id`;
const shapeComment = c => ({ ...c, id: Number(c.id), user_id: Number(c.user_id) });
const getComment = async id => shapeComment(await get(`${COMMENT_SELECT} WHERE c.id = ?`, [id]));

app.get('/api/videos/:id/comments', requireAuth, h(async (req, res) => {
  res.json((await all(`${COMMENT_SELECT} WHERE c.video_id = ? ORDER BY c.id`, [req.params.id])).map(shapeComment));
}));
app.post('/api/videos/:id/comments', requireAuth, h(async (req, res) => {
  const body = String(req.body.body || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'Comment is empty' });
  if (!await videoExists(req.params.id)) return res.status(404).json({ error: 'Video not found' });
  const r = await run('INSERT INTO comments (video_id, user_id, body) VALUES (?, ?, ?)', [req.params.id, req.user.id, body]);
  res.json(await getComment(Number(r.lastInsertRowid)));
}));
async function ownComment(req, res, { allowAdmin = false } = {}) {
  const c = await get('SELECT * FROM comments WHERE id = ?', [req.params.id]);
  if (!c) { res.status(404).json({ error: 'Comment not found' }); return null; }
  if (Number(c.user_id) !== req.user.id && !(allowAdmin && isAdmin(req.user))) {
    res.status(403).json({ error: 'Not your comment' }); return null;
  }
  return c;
}
app.patch('/api/comments/:id', requireAuth, h(async (req, res) => {
  const c = await ownComment(req, res); if (!c) return;
  const body = String(req.body.body || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'Comment is empty' });
  await run('UPDATE comments SET body = ? WHERE id = ?', [body, c.id]);
  res.json(await getComment(c.id));
}));
app.delete('/api/comments/:id', requireAuth, h(async (req, res) => {
  const c = await ownComment(req, res, { allowAdmin: true }); if (!c) return;
  await run('DELETE FROM comments WHERE id = ?', [c.id]);
  res.json({ ok: true });
}));

// ----- Profile -----
app.get('/api/users', requireAuth, h(async (_req, res) => {
  const rows = await all(`SELECT u.id, u.username, u.bio,
      (SELECT COUNT(*) FROM videos v WHERE v.user_id = u.id) AS videos
    FROM users u ORDER BY u.id`);
  res.json(rows.map(u => ({ ...u, id: Number(u.id), videos: Number(u.videos) })));
}));
app.patch('/api/me', requireAuth, h(async (req, res) => {
  const bio = String(req.body.bio ?? '').slice(0, 160);
  await run('UPDATE users SET bio = ? WHERE id = ?', [bio, req.user.id]);
  res.json({ ...req.user, bio });
}));
app.delete('/api/me', requireAuth, h(async (req, res) => {
  // Deleting the admin would free the admin name for anyone to register.
  if (isAdmin(req.user))
    return res.status(400).json({ error: 'The admin account can’t be deleted. Change ADMIN_USERNAME to another member first.' });
  await deleteUser(req.user.id);
  clearSession(res);
  res.json({ ok: true });
}));

// ----- Admin -----
app.get('/api/admin', requireAdmin, h(async (_req, res) => {
  const users = await all(`SELECT u.id, u.username, u.bio, u.created_at,
      (SELECT COUNT(*) FROM videos v WHERE v.user_id = u.id) AS videos,
      (SELECT COUNT(*) FROM comments c WHERE c.user_id = u.id) AS comments
    FROM users u ORDER BY u.id`);
  res.json({
    inviteCode: await getInviteCode(),
    maxMembers: MAX_USERS,
    users: users.map(u => ({ ...u, id: Number(u.id), videos: Number(u.videos), comments: Number(u.comments), isAdmin: isAdmin(u) })),
  });
}));

app.put('/api/admin/invite', requireAdmin, h(async (req, res) => {
  const code = String(req.body?.code ?? '').trim();
  if (code.length < 4 || code.length > 64) return res.status(400).json({ error: 'Invite code must be 4–64 characters' });
  await run(`INSERT INTO settings (key, value) VALUES ('invite_code', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [code]);
  res.json({ inviteCode: code });
}));

async function targetUser(req, res) {
  const u = await get('SELECT id, username FROM users WHERE id = ?', [req.params.id]);
  if (!u) { res.status(404).json({ error: 'Member not found' }); return null; }
  return { id: Number(u.id), username: u.username };
}

// Edit a member: { username } renames them, { bio } changes their bio,
// { resetPassword: true } sets a new random password, logs them out
// everywhere, and returns it once so the admin can pass it on.
app.patch('/api/admin/users/:id', requireAdmin, h(async (req, res) => {
  const u = await targetUser(req, res); if (!u) return;
  const { username, bio, resetPassword } = req.body || {};
  const result = {};
  if (username !== undefined && username !== u.username) {
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) return res.status(400).json({ error: USERNAME_HINT });
    // Admin status is tied to ADMIN_USERNAME, so renaming the admin would lock you out.
    if (isAdmin(u)) return res.status(400).json({ error: 'Can’t rename the admin account (it would lose admin access). Change ADMIN_USERNAME first.' });
    if (ADMIN_USERNAME && username.toLowerCase() === ADMIN_USERNAME)
      return res.status(400).json({ error: 'That name is reserved for the admin' });
    try { await run('UPDATE users SET username = ? WHERE id = ?', [username, u.id]); }
    catch (e) {
      if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'Username taken' });
      throw e;
    }
    result.username = username;
  }
  if (bio !== undefined) {
    result.bio = String(bio).slice(0, 160);
    await run('UPDATE users SET bio = ? WHERE id = ?', [result.bio, u.id]);
  }
  if (resetPassword) {
    // Easy to read aloud: no 0/O or 1/l/I.
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    result.newPassword = Array.from(crypto.randomBytes(10), b => alphabet[b % alphabet.length]).join('');
    await db.batch([
      { sql: 'UPDATE users SET password_hash = ? WHERE id = ?', args: [await hashPassword(result.newPassword), u.id] },
      { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [u.id] },
    ], 'write');
  }
  res.json({ id: u.id, ...result });
}));

app.delete('/api/admin/users/:id', requireAdmin, h(async (req, res) => {
  const u = await targetUser(req, res); if (!u) return;
  if (u.id === req.user.id) return res.status(400).json({ error: 'The admin account can’t be deleted. Change ADMIN_USERNAME to another member first.' });
  await deleteUser(u.id);
  res.json({ ok: true });
}));

// Errors (e.g. file too large) come back as JSON
app.use((err, _req, res, _next) => {
  const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 500;
  res.status(status).json({ error: status === 413 ? 'Video is over 100 MB' : 'Something went wrong' });
  if (status === 500) console.error(err);
});

module.exports = app;

// `node server.js` runs it locally; on Vercel, api/index.js imports the app instead.
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Ten is running at http://localhost:${PORT}`);
    console.log(`Database: ${process.env.TURSO_DATABASE_URL ? 'Turso' : 'local ten.db'} · Videos: ${USE_BLOB ? 'Vercel Blob' : 'local uploads/'}`);
    if (INVITE_CODE === DEV_INVITE_CODE) console.log(`Invite code: ${DEV_INVITE_CODE} (local default — set INVITE_CODE to change)`);
    if (!INVITE_CODE) console.log('No INVITE_CODE set: joining stays closed until the admin saves an invite code');
    console.log(ADMIN_USERNAME ? `Admin: ${ADMIN_USERNAME}` : 'No admin (set ADMIN_USERNAME to enable the admin panel)');
  });
}
