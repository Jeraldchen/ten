// Ten — a tiny TikTok for ten friends.
//
// Runs two ways with the same code:
//   • Locally:   SQLite file (ten.db) + videos saved to ./uploads
//   • On Vercel: Turso (hosted SQLite) + Vercel Blob for videos
// The mode is picked from environment variables (see README).
const express = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { promisify } = require('node:util');
const { createClient } = require('@libsql/client');
const { del: deleteBlob, head: headBlob, list: listBlobs, issueSignedToken, presignUrl } = require('@vercel/blob');
const { handleUploadPresigned } = require('@vercel/blob/client');

// Starting invite code. Once the admin changes it in the app, the new code is
// stored in the database and takes priority over this. On Vercel there is no
// public fallback: without INVITE_CODE (or a code set in the app), joining is closed.
const INVITE_CODE = process.env.INVITE_CODE || (process.env.VERCEL ? null : 'ten-friends');
// The member with this username is the admin (case-insensitive). Unset = no admin.
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
const MAX_USERS = 10;
const MAX_VIDEO_MB = 100;
const MAX_VIDEO_BYTES = MAX_VIDEO_MB * 1024 * 1024;
const EXT_BY_TYPE = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' };
const VIDEO_TYPES = Object.keys(EXT_BY_TYPE);
const CAPTION_MAX = 300;
const COMMENT_MAX = 500;
const BIO_MAX = 160;
const HOUR_MS = 3600 * 1000;
const SESSION_DAYS = 30;
// Vercel Blob is used when the project has a Blob store connected. New stores
// authenticate with BLOB_STORE_ID + Vercel's OIDC token; older ones with a
// read-write token. The SDK handles either.
const USE_BLOB = !!(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN);
const BLOB_ACCESS = process.env.BLOB_ACCESS === 'public' ? 'public' : 'private';
// Signed video links work without a login until they expire, so keep them short.
// The feed fetches fresh links on every load.
const VIEW_LINK_HOURS = 2;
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
  'CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)',
], 'write');

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();
// Constant-time comparison for secrets of any length.
const sameSecret = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));
// Request bodies are untrusted JSON: anything that isn't a string counts as empty.
const str = v => (typeof v === 'string' ? v : '');
const isUniqueViolation = e => String(e?.message).includes('UNIQUE');

// ---------- Passwords (scrypt, no extra dependency) ----------
// Async so hashing doesn't block other requests.
const scrypt = promisify(crypto.scrypt);
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(pw, salt, 64)).toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const hash = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}
// Used when the username doesn't exist, so a failed login takes the same time
// either way and doesn't reveal who is a member.
let dummyHash = null;
const getDummyHash = () => (dummyHash ??= hashPassword(crypto.randomBytes(16).toString('hex')));

// ---------- Rate limiting ----------
// Small in-memory fixed-window limiter. On Vercel each instance keeps its own
// counts, so this slows guessing down rather than giving an exact global limit.
function rateLimit({ windowMs, max, key }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    if (hits.size > 5000) for (const [k, e] of hits) if (e.reset <= now) hits.delete(k);
    const k = key(req);
    let e = hits.get(k);
    if (!e || e.reset <= now) hits.set(k, (e = { n: 0, reset: now + windowMs }));
    if (++e.n > max) {
      res.setHeader('Retry-After', Math.ceil((e.reset - now) / 1000));
      return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    }
    next();
  };
}
const WINDOW_MS = 15 * 60 * 1000;
const limitByIp = max => rateLimit({ windowMs: WINDOW_MS, max, key: req => req.ip });
const limitLoginByName = rateLimit({
  windowMs: WINDOW_MS, max: 10, key: req => str(req.body?.username).toLowerCase(),
});

// ---------- Sessions ----------
// The cookie holds a random token; the database only stores its SHA-256 hash,
// so a leaked database doesn't hand out live sessions.
function parseCookies(header = '') {
  return Object.fromEntries(
    header.split(';').map(c => c.trim().split('=')).filter(p => p[0])
      .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
const hashToken = token => sha256(token).toString('hex');
const isHttps = req => req.secure || req.headers['x-forwarded-proto'] === 'https';
async function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * HOUR_MS);
  await db.batch([
    { sql: 'DELETE FROM sessions WHERE expires_at <= ?', args: [new Date().toISOString()] },
    { sql: 'INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
      args: [hashToken(token), userId, expires.toISOString()] },
  ], 'write');
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Expires=${expires.toUTCString()}${isHttps(req) ? '; Secure' : ''}`);
}
function clearSession(res) {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}
function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in' });
  next();
}
const isAdminName = name => !!ADMIN_USERNAME && name.toLowerCase() === ADMIN_USERNAME;
const isAdmin = user => !!user && isAdminName(user.username);
const requireAdmin = [requireAuth, (req, res, next) => {
  if (!isAdmin(req.user)) return res.status(403).json({ error: 'Admins only' });
  next();
}];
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
  if (current && current.validUntil - Date.now() > HOUR_MS) return current;
  readTokenPromise = issueSignedToken({
    pathname: '*', operations: ['get', 'head'], validUntil: Date.now() + VIEW_LINK_HOURS * HOUR_MS,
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
  } catch (e) { console.error('Could not delete media', e.message); }
}
// Removes every Blob file under videos/<id>/, including uploads that never
// became a post (e.g. the tab was closed between upload and posting).
async function removeUserUploads(userId) {
  if (!USE_BLOB) return;
  try {
    let cursor;
    do {
      const page = await listBlobs({ prefix: `videos/${userId}/`, cursor });
      if (page.blobs.length) await deleteBlob(page.blobs.map(b => b.url));
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  } catch (e) { console.error('Could not delete uploads', e.message); }
}
// Uploads must go to videos/<your user id>/<random id>.<ext>, so people can't
// write into (or attach) someone else's files.
const isOwnBlobPath = (pathname, userId) =>
  typeof pathname === 'string' && new RegExp(`^videos/${userId}/[A-Za-z0-9-]{16,64}\\.(mp4|webm|mov)$`).test(pathname);

// ---------- App ----------
const app = express();
app.disable('x-powered-by');
// Behind a reverse proxy (Vercel, Render, Fly.io…), the client IP used for rate
// limiting comes from X-Forwarded-For. TRUST_PROXY = number of proxy hops to
// trust; defaults to 1 on Vercel and 0 (direct connections) elsewhere.
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? (process.env.VERCEL ? 1 : 0)));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(express.json());
app.use(h(async (req, _res, next) => {
  await ready;
  req.user = null;
  const token = parseCookies(req.headers.cookie).sid;
  if (token) {
    const tokenHash = hashToken(token);
    const row = await get(`SELECT u.id, u.username, u.bio FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?`, [tokenHash, new Date().toISOString()]);
    if (row) { req.user = { id: Number(row.id), username: row.username, bio: row.bio }; req.tokenHash = tokenHash; }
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

async function getInviteCode() {
  const row = await get("SELECT value FROM settings WHERE key = 'invite_code'");
  return row ? row.value : INVITE_CODE;
}

// Deletes videos matching `where` (with args) plus their likes, comments and
// files. Returns the batch statements so callers can add their own.
async function videoDeletes(where, args) {
  const files = await all(`SELECT filename FROM videos WHERE ${where}`, args);
  const ids = `SELECT id FROM videos WHERE ${where}`;
  return {
    files,
    statements: [
      { sql: `DELETE FROM likes WHERE video_id IN (${ids})`, args },
      { sql: `DELETE FROM comments WHERE video_id IN (${ids})`, args },
      { sql: `DELETE FROM videos WHERE ${where}`, args },
    ],
  };
}

// Removes a member and everything they made: videos (and their files), likes,
// comments, and sessions. Frees their seat.
async function deleteUser(id) {
  const { files, statements } = await videoDeletes('user_id = ?', [id]);
  await db.batch([
    ...statements,
    { sql: 'DELETE FROM likes WHERE user_id = ?', args: [id] },
    { sql: 'DELETE FROM comments WHERE user_id = ?', args: [id] },
    { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [id] },
    { sql: 'DELETE FROM users WHERE id = ?', args: [id] },
  ], 'write');
  await Promise.all(files.map(f => removeMedia(f.filename)));
  await removeUserUploads(id);
}

app.get('/api/config', (_req, res) => res.json({
  blob: USE_BLOB, blobAccess: BLOB_ACCESS, maxVideoBytes: MAX_VIDEO_BYTES, maxVideoMb: MAX_VIDEO_MB,
  maxMembers: MAX_USERS, captionMax: CAPTION_MAX, commentMax: COMMENT_MAX, bioMax: BIO_MAX,
}));

// ----- Auth -----
app.post('/api/register', limitByIp(20), h(async (req, res) => {
  const username = str(req.body?.username), password = str(req.body?.password), invite = str(req.body?.invite);
  const code = await getInviteCode();
  if (!code) return res.status(403).json({ error: 'Joining is closed until the owner sets an invite code' });
  if (!sameSecret(invite.trim(), code)) return res.status(403).json({ error: 'Wrong invite code' });
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: USERNAME_HINT });
  // Admin rights follow ADMIN_USERNAME, so nobody may register that name. The
  // owner joins first and sets ADMIN_USERNAME afterwards (see README).
  if (isAdminName(username)) return res.status(400).json({ error: 'That name is reserved for the admin' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const full = () => res.status(403).json({ error: `Ten is full — all ${MAX_USERS} spots are taken` });
  if (Number((await get('SELECT COUNT(*) AS n FROM users')).n) >= MAX_USERS) return full();
  try {
    // Check the seat count and insert in one statement, so simultaneous
    // sign-ups can't push the group past MAX_USERS.
    const r = await run(`INSERT INTO users (username, password_hash)
      SELECT ?, ? WHERE (SELECT COUNT(*) FROM users) < ?`, [username, await hashPassword(password), MAX_USERS]);
    if (!r.rowsAffected) return full();
    const id = Number(r.lastInsertRowid);
    await createSession(req, res, id);
    res.json({ id, username });
  } catch (e) {
    if (isUniqueViolation(e)) return res.status(409).json({ error: 'Username taken' });
    throw e;
  }
}));

app.post('/api/login', limitByIp(30), limitLoginByName, h(async (req, res) => {
  const username = str(req.body?.username), password = str(req.body?.password);
  const u = await get('SELECT * FROM users WHERE username = ?', [username]);
  const ok = await verifyPassword(password, u ? u.password_hash : await getDummyHash());
  if (!u || !ok) return res.status(401).json({ error: 'Wrong username or password' });
  await createSession(req, res, Number(u.id));
  res.json({ id: Number(u.id), username: u.username });
}));

app.post('/api/logout', h(async (req, res) => {
  if (req.tokenHash) await run('DELETE FROM sessions WHERE token = ?', [req.tokenHash]);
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
    filename: (_req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + EXT_BY_TYPE[file.mimetype]),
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
  const caption = str(req.body?.caption).slice(0, CAPTION_MAX);
  const r = await run('INSERT INTO videos (user_id, filename, caption) VALUES (?, ?, ?)', [req.user.id, filename, caption]);
  res.json(await getVideo(req.user.id, Number(r.lastInsertRowid)));
}));

// Loads the row with id req.params.id from `table` if the logged-in member
// owns it; with allowAdmin, the admin passes too (used for removing posts and
// comments — the admin can delete but not rewrite them). Otherwise it sends
// 404/403 and returns null.
async function findOwned(req, res, table, label, { allowAdmin = false } = {}) {
  const row = await get(`SELECT * FROM ${table} WHERE id = ?`, [req.params.id]);
  if (!row) { res.status(404).json({ error: `${label} not found` }); return null; }
  if (Number(row.user_id) !== req.user.id && !(allowAdmin && isAdmin(req.user))) {
    res.status(403).json({ error: `Not your ${label.toLowerCase()}` }); return null;
  }
  return row;
}
const ownVideo = (req, res, opts) => findOwned(req, res, 'videos', 'Video', opts);
const ownComment = (req, res, opts) => findOwned(req, res, 'comments', 'Comment', opts);

app.patch('/api/videos/:id', requireAuth, h(async (req, res) => {
  const v = await ownVideo(req, res); if (!v) return;
  const caption = str(req.body?.caption).slice(0, CAPTION_MAX);
  await run('UPDATE videos SET caption = ? WHERE id = ?', [caption, v.id]);
  res.json(await getVideo(req.user.id, v.id));
}));

app.delete('/api/videos/:id', requireAuth, h(async (req, res) => {
  const v = await ownVideo(req, res, { allowAdmin: true }); if (!v) return;
  const { files, statements } = await videoDeletes('id = ?', [v.id]);
  await db.batch(statements, 'write');
  await Promise.all(files.map(f => removeMedia(f.filename)));
  res.json({ ok: true });
}));

// ----- Likes -----
const videoExists = async id => !!(await get('SELECT 1 FROM videos WHERE id = ?', [id]));
const requireVideo = h(async (req, res, next) => {
  if (!await videoExists(req.params.id)) return res.status(404).json({ error: 'Video not found' });
  next();
});
const likeCount = async id => ({ likes: Number((await get('SELECT COUNT(*) AS n FROM likes WHERE video_id = ?', [id])).n) });
app.post('/api/videos/:id/like', requireAuth, requireVideo, h(async (req, res) => {
  await run('INSERT OR IGNORE INTO likes (user_id, video_id) VALUES (?, ?)', [req.user.id, req.params.id]);
  res.json(await likeCount(req.params.id));
}));
app.delete('/api/videos/:id/like', requireAuth, requireVideo, h(async (req, res) => {
  await run('DELETE FROM likes WHERE user_id = ? AND video_id = ?', [req.user.id, req.params.id]);
  res.json(await likeCount(req.params.id));
}));

// ----- Comments -----
const COMMENT_SELECT = `SELECT c.id, c.body, c.created_at, c.user_id, u.username
  FROM comments c JOIN users u ON u.id = c.user_id`;
const shapeComment = c => ({ ...c, id: Number(c.id), user_id: Number(c.user_id) });
const getComment = async id => shapeComment(await get(`${COMMENT_SELECT} WHERE c.id = ?`, [id]));
const commentBody = req => str(req.body?.body).trim().slice(0, COMMENT_MAX);

app.get('/api/videos/:id/comments', requireAuth, requireVideo, h(async (req, res) => {
  res.json((await all(`${COMMENT_SELECT} WHERE c.video_id = ? ORDER BY c.id`, [req.params.id])).map(shapeComment));
}));
app.post('/api/videos/:id/comments', requireAuth, h(async (req, res) => {
  const body = commentBody(req);
  if (!body) return res.status(400).json({ error: 'Comment is empty' });
  if (!await videoExists(req.params.id)) return res.status(404).json({ error: 'Video not found' });
  const r = await run('INSERT INTO comments (video_id, user_id, body) VALUES (?, ?, ?)', [req.params.id, req.user.id, body]);
  res.json(await getComment(Number(r.lastInsertRowid)));
}));
app.patch('/api/comments/:id', requireAuth, h(async (req, res) => {
  const c = await ownComment(req, res); if (!c) return;
  const body = commentBody(req);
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
  const bio = str(req.body?.bio).slice(0, BIO_MAX);
  await run('UPDATE users SET bio = ? WHERE id = ?', [bio, req.user.id]);
  res.json({ ...req.user, bio });
}));
app.delete('/api/me', requireAuth, h(async (req, res) => {
  // If the admin account were deleted, anyone could later claim its name.
  if (isAdmin(req.user))
    return res.status(400).json({ error: 'The admin account can’t be deleted. Unset ADMIN_USERNAME first.' });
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
  const code = str(req.body?.code).trim();
  if (code.length < 6 || code.length > 64) return res.status(400).json({ error: 'Invite code must be 6–64 characters' });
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
  if ((username !== undefined && typeof username !== 'string') || (bio !== undefined && typeof bio !== 'string'))
    return res.status(400).json({ error: 'Username and bio must be text' });
  const result = {};
  if (username !== undefined && username !== u.username) {
    if (!USERNAME_RE.test(username)) return res.status(400).json({ error: USERNAME_HINT });
    // Admin status is tied to ADMIN_USERNAME, so renaming the admin would lock you out.
    if (isAdmin(u)) return res.status(400).json({ error: 'Can’t rename the admin account (it would lose admin access). Change ADMIN_USERNAME first.' });
    if (isAdminName(username)) return res.status(400).json({ error: 'That name is reserved for the admin' });
    try { await run('UPDATE users SET username = ? WHERE id = ?', [username, u.id]); }
    catch (e) {
      if (isUniqueViolation(e)) return res.status(409).json({ error: 'Username taken' });
      throw e;
    }
    result.username = username;
  }
  if (bio !== undefined) {
    result.bio = bio.slice(0, BIO_MAX);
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
  if (u.id === req.user.id) return res.status(400).json({ error: 'The admin account can’t be deleted' });
  await deleteUser(u.id);
  res.json({ ok: true });
}));

// Errors come back as JSON. Client mistakes (bad JSON, wrong upload field,
// file too large) keep their 4xx status; anything else is a 500.
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `Video is over ${MAX_VIDEO_MB} MB` });
    return res.status(400).json({ error: 'Send one video in the "video" field' });
  }
  const status = err.status || err.statusCode;
  if (status >= 400 && status < 500) return res.status(status).json({ error: status === 413 ? 'Request is too large' : 'Bad request' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

module.exports = app;

// `node server.js` runs it locally; on Vercel, api/index.js imports the app instead.
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Ten is running at http://localhost:${PORT}`);
    console.log(`Database: ${process.env.TURSO_DATABASE_URL ? 'Turso' : 'local ten.db'} · Videos: ${USE_BLOB ? 'Vercel Blob' : 'local uploads/'}`);
    if (INVITE_CODE === 'ten-friends') console.log('Invite code: ten-friends (default — set INVITE_CODE to change)');
    console.log(ADMIN_USERNAME ? `Admin: ${ADMIN_USERNAME}` : 'No admin (set ADMIN_USERNAME to enable the admin panel)');
  });
}
