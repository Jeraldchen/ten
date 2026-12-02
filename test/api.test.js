const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createClient } = require('@libsql/client');
const { startServer } = require('./helpers');

let s;
before(async () => { s = await startServer({ ADMIN_USERNAME: 'boss' }); });
after(() => s.close());

const join = (username, extra = {}) =>
  s.call('POST', '/api/register', { body: { username, password: 'secret1', invite: 'let-me-in', ...extra } });

test('sends security headers and hides X-Powered-By', async () => {
  const { headers } = await s.call('GET', '/api/config');
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('x-frame-options'), 'DENY');
  assert.match(headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(headers.get('x-powered-by'), null);
});

test('rejects a wrong invite code', async () => {
  const r = await join('alice', { invite: 'nope' });
  assert.equal(r.status, 403);
});

test('wrongly typed or malformed bodies get 4xx, not 500', async () => {
  assert.equal((await join('typo1', { invite: 123 })).status, 403);
  assert.equal((await join('typo2', { password: 1234567 })).status, 400);
  assert.equal((await s.call('POST', '/api/login', { raw: '{not json' })).status, 400);
  assert.equal((await s.call('POST', '/api/login', { body: { username: ['x'], password: {} } })).status, 401);
});

test('nobody can register the admin username, in any letter case', async () => {
  for (const name of ['boss', 'BOSS', 'Boss']) {
    const r = await join(name);
    assert.equal(r.status, 400, name);
    assert.match(r.data.error, /reserved/);
  }
});

test('registers, logs in, and stores only a hash of the session token', async () => {
  const r = await join('carol');
  assert.equal(r.status, 200);
  assert.ok(r.cookie.startsWith('sid='));
  const token = r.cookie.slice(4);
  assert.equal((await s.call('GET', '/api/me', { cookie: r.cookie })).data.user.username, 'carol');

  const db = createClient({ url: 'file:' + s.dbPath });
  const rows = (await db.execute('SELECT token FROM sessions')).rows.map(x => x.token);
  db.close();
  assert.ok(rows.length >= 1);
  assert.ok(!rows.includes(token), 'raw token must not be stored');

  await s.call('POST', '/api/logout', { cookie: r.cookie });
  assert.equal((await s.call('GET', '/api/me', { cookie: r.cookie })).data.user, null);
});

test('only the owner can edit a comment; the admin cannot delete their own account', async () => {
  // The documented setup is "join first, then set ADMIN_USERNAME". Registration
  // now refuses that name, so insert the admin row directly to simulate it.
  const db = createClient({ url: 'file:' + s.dbPath });
  await db.execute({ sql: 'INSERT INTO users (username, password_hash) SELECT ?, password_hash FROM users WHERE username = ?', args: ['boss', 'carol'] });
  await db.execute({ sql: 'INSERT INTO videos (user_id, filename) VALUES ((SELECT id FROM users WHERE username = ?), ?)', args: ['carol', 'x.mp4'] });
  db.close();

  const admin = await s.call('POST', '/api/login', { body: { username: 'boss', password: 'secret1' } });
  assert.equal(admin.status, 200);
  const del = await s.call('DELETE', '/api/me', { cookie: admin.cookie });
  assert.equal(del.status, 400);

  const carol = await s.call('POST', '/api/login', { body: { username: 'carol', password: 'secret1' } });
  const dave = await join('dave');
  const videos = (await s.call('GET', '/api/videos', { cookie: carol.cookie })).data;
  const c = await s.call('POST', `/api/videos/${videos[0].id}/comments`, { cookie: carol.cookie, body: { body: 'hi' } });
  assert.equal(c.status, 200);
  assert.equal((await s.call('PATCH', `/api/comments/${c.data.id}`, { cookie: dave.cookie, body: { body: 'x' } })).status, 403);
  assert.equal((await s.call('DELETE', `/api/comments/${c.data.id}`, { cookie: admin.cookie })).status, 200);
  assert.equal((await s.call('GET', '/api/videos/99999/comments', { cookie: carol.cookie })).status, 404);
});

test('login attempts for one username are rate limited', async () => {
  let last;
  for (let i = 0; i < 11; i++) last = await s.call('POST', '/api/login', { body: { username: 'erin', password: 'wrong' } });
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
});
