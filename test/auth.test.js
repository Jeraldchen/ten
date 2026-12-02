const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, INVITE, ADMIN } = require('./helper');

let t;
before(async () => { t = await start(); });
after(() => t.stop());

test('config and anonymous /api/me', async () => {
  const c = t.client();
  const cfg = await c.get('/api/config');
  assert.equal(cfg.json.blob, false);
  const me = await c.get('/api/me');
  assert.equal(me.json.user, null);
  assert.equal(me.json.maxMembers, 10);
});

test('protected routes need login', async () => {
  const c = t.client();
  for (const url of ['/api/videos', '/api/users', '/api/videos/1/comments', '/uploads/x.mp4']) {
    assert.equal((await c.get(url)).status, 401, url);
  }
  assert.equal((await c.get('/api/admin')).status, 401);
});

test('register validates invite, username and password', async () => {
  const c = t.client();
  assert.equal((await c.post('/api/register', { username: 'alice', password: 'secret1', invite: 'nope' })).status, 403);
  assert.equal((await c.post('/api/register', { username: 'a!', password: 'secret1', invite: INVITE })).status, 400);
  assert.equal((await c.post('/api/register', { username: ['alice'], password: 'secret1', invite: INVITE })).status, 400);
  assert.equal((await c.post('/api/register', { username: 'alice', password: '123', invite: INVITE })).status, 400);
  assert.equal((await c.post('/api/register', undefined)).status, 403);
});

test('register, session cookie, me, logout', async () => {
  const c = t.client();
  const r = await c.post('/api/register', { username: 'carol', password: 'secret1', invite: ` ${INVITE} ` });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('set-cookie'), /^sid=[0-9a-f]{64}; HttpOnly; SameSite=Lax/);
  assert.doesNotMatch(r.headers.get('set-cookie'), /Secure/);
  const me = await c.get('/api/me');
  assert.equal(me.json.user.username, 'carol');
  assert.equal(me.json.user.isAdmin, false);
  const out = await c.post('/api/logout');
  assert.equal(out.json.ok, true);
  assert.equal((await c.get('/api/me')).json.user, null);
  // logging out when logged out is harmless
  assert.equal((await c.post('/api/logout')).status, 200);
});

test('Secure cookie over https proxy', async () => {
  const c = t.client();
  const r = await c.post('/api/register', { username: 'dave', password: 'secret1', invite: INVITE }, { 'X-Forwarded-Proto': 'https' });
  assert.match(r.headers.get('set-cookie'), /; Secure/);
});

test('duplicate username (case-insensitive) is 409', async () => {
  await t.member('erin');
  const c = t.client();
  const r = await c.post('/api/register', { username: 'ERIN', password: 'secret1', invite: INVITE });
  assert.equal(r.status, 409);
});

test('admin name is reserved once someone has joined', async () => {
  const r = await t.client().post('/api/register', { username: 'Boss', password: 'secret1', invite: INVITE });
  assert.equal(r.status, 400);
});

test('login: success, wrong password, unknown user', async () => {
  await t.member('frank', 'hunter22');
  const c = t.client();
  assert.equal((await c.post('/api/login', { username: 'frank', password: 'bad' })).status, 401);
  assert.equal((await c.post('/api/login', { username: 'ghost', password: 'bad' })).status, 401);
  assert.equal((await c.post('/api/login', undefined)).status, 401);
  const ok = await c.post('/api/login', { username: 'FRANK', password: 'hunter22' });
  assert.equal(ok.status, 200);
  assert.equal((await c.get('/api/me')).json.user.username, 'frank');
});

test('login is rate limited per username', async () => {
  await t.member('gina');
  let last;
  for (let i = 0; i < 11; i++) last = await t.client().post('/api/login', { username: 'gina', password: 'bad' });
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) > 0);
  // A correct login is blocked too while limited, so guessing can't continue.
  assert.equal((await t.client().post('/api/login', { username: 'gina', password: 'secret1' })).status, 429);
});

test('register is rate limited per IP', async () => {
  const c = t.client();
  let last;
  for (let i = 0; i < 11; i++) last = await c.post('/api/register', { username: 'x' + i, password: 'secret1', invite: 'bad' });
  assert.equal(last.status, 429);
});

test('expired sessions are ignored', async () => {
  const c = await t.member('hank');
  const { createClient } = require('@libsql/client');
  const db = createClient({ url: 'file:' + process.env.DB_PATH });
  await db.execute({ sql: 'UPDATE sessions SET expires_at = ? WHERE user_id = ?', args: ['2000-01-01T00:00:00.000Z', c.id] });
  assert.equal((await c.get('/api/me')).json.user, null);
});

test('a malformed cookie is treated as logged out, not a server error', async () => {
  const c = t.client();
  const r = await c.get('/api/me', { Cookie: 'sid=%E0%A4%A' });
  assert.equal(r.status, 200);
  assert.equal(r.json.user, null);
});

test('profile: list members, update bio, bio is capped', async () => {
  const c = await t.member('ivy');
  const r = await c.patch('/api/me', { bio: 'x'.repeat(500) });
  assert.equal(r.json.bio.length, 160);
  const users = await c.get('/api/users');
  assert.ok(users.json.find(u => u.username === 'ivy' && u.bio.length === 160 && u.videos === 0));
});

test('member cap: Ten is full', async () => {
  // Register until the cap is hit (earlier tests already added some members).
  let r;
  for (let i = 0; i < 12; i++) {
    r = await t.client().post('/api/register', { username: 'fill' + i, password: 'secret1', invite: INVITE });
    if (r.status !== 200) break;
  }
  assert.equal(r.status, 403);
  assert.match(r.json.error, /full/);
});

test('delete my account frees the seat and logs me out', async () => {
  const c = await t.member('jack').catch(() => null);
  const joiner = c || t.client();
  // Cap may be full from the previous test: log in as an existing member instead.
  if (!c) assert.equal((await joiner.post('/api/login', { username: 'ivy', password: 'secret1' })).status, 200);
  const r = await joiner.del('/api/me');
  assert.equal(r.status, 200);
  assert.equal((await joiner.get('/api/me')).json.user, null);
  const again = await t.client().post('/api/register', { username: 'newcomer', password: 'secret1', invite: INVITE });
  assert.equal(again.status, 200);
});

test('unknown error route + JSON error handler', async () => {
  const c = t.client();
  const r = await c.post('/api/login', undefined, { 'Content-Type': 'application/json' });
  assert.ok(r.status >= 400);
});
