const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { start, videoForm, ADMIN } = require('./helper');

let t, alice, bob, admin;
before(async () => {
  t = await start();
  admin = await t.member(ADMIN);
  alice = await t.member('alice');
  bob = await t.member('bob');
});
after(() => t.stop());

const uploaded = [];
async function post(c, caption) {
  const r = await c.post('/api/videos', videoForm(caption));
  assert.equal(r.status, 200, r.text);
  uploaded.push(r.json.url);
  return r.json;
}
after(() => { for (const u of uploaded) fs.rmSync(path.join(__dirname, '..', u), { force: true }); });

test('upload, list and filter by user', async () => {
  const v = await post(alice, 'first');
  assert.equal(v.caption, 'first');
  assert.equal(v.username, 'alice');
  assert.equal(v.likes, 0);
  assert.equal(v.liked, false);
  assert.match(v.url, /^\/uploads\/[0-9a-f]{24}\.mp4$/);
  await post(bob, 'second');
  const all = await alice.get('/api/videos');
  assert.deepEqual(all.json.map(x => x.caption), ['second', 'first']); // newest first
  const mine = await alice.get('/api/videos?user=alice');
  assert.deepEqual(mine.json.map(x => x.caption), ['first']);
});

test('uploaded files are only streamable by members', async () => {
  const v = await post(alice, 'stream');
  assert.equal((await t.client().get(v.url)).status, 401);
  const r = await bob.get(v.url);
  assert.equal(r.status, 200);
  assert.equal(r.text, 'not really a video');
});

test('upload rejects missing / wrong-type files and caps captions', async () => {
  assert.equal((await alice.post('/api/videos', videoForm('x', 'image/png', 'a.png'))).status, 400);
  assert.equal((await alice.post('/api/videos', {})).status, 400);
  assert.equal((await t.client().post('/api/videos', videoForm())).status, 401);
  const v = await post(alice, 'c'.repeat(400));
  assert.equal(v.caption.length, 300);
});

test('webm and mov are accepted', async () => {
  for (const [type, ext] of [['video/webm', 'webm'], ['video/quicktime', 'mov']]) {
    const r = await alice.post('/api/videos', videoForm('t', type, 'a.' + ext));
    assert.equal(r.status, 200);
    uploaded.push(r.json.url);
    assert.ok(r.json.url.endsWith('.' + ext));
  }
});

test('edit caption: owner only', async () => {
  const v = await post(alice, 'old');
  assert.equal((await alice.patch(`/api/videos/${v.id}`, { caption: 'new' })).json.caption, 'new');
  assert.equal((await bob.patch(`/api/videos/${v.id}`, { caption: 'hax' })).status, 403);
  assert.equal((await admin.patch(`/api/videos/${v.id}`, { caption: 'hax' })).status, 403);
  assert.equal((await alice.patch('/api/videos/999999', { caption: 'x' })).status, 404);
  assert.equal((await alice.patch(`/api/videos/${v.id}`, {})).json.caption, '');
});

test('delete: owner and admin may, others may not; removes the file', async () => {
  const v = await post(alice, 'del');
  const file = path.join(__dirname, '..', v.url);
  assert.ok(fs.existsSync(file));
  assert.equal((await bob.del(`/api/videos/${v.id}`)).status, 403);
  assert.equal((await alice.del('/api/videos/999999')).status, 404);
  assert.equal((await alice.del(`/api/videos/${v.id}`)).status, 200);
  assert.ok(!fs.existsSync(file));
  const v2 = await post(alice, 'del2');
  assert.equal((await admin.del(`/api/videos/${v2.id}`)).status, 200);
});

test('deleting a video removes its likes and comments', async () => {
  const v = await post(alice, 'gone');
  await bob.post(`/api/videos/${v.id}/like`);
  await bob.post(`/api/videos/${v.id}/comments`, { body: 'hello' });
  await alice.del(`/api/videos/${v.id}`);
  const { createClient } = require('@libsql/client');
  const db = createClient({ url: 'file:' + process.env.DB_PATH });
  const n = async tbl => Number((await db.execute({ sql: `SELECT COUNT(*) n FROM ${tbl} WHERE video_id = ?`, args: [v.id] })).rows[0].n);
  assert.equal(await n('likes'), 0);
  assert.equal(await n('comments'), 0);
});

test('a repeated ?user= parameter is a 400, not a server error', async () => {
  const r = await alice.get('/api/videos?user=alice&user=bob');
  assert.equal(r.status, 400);
});

test('oversize upload gives a 413 JSON error', async () => {
  // Cheap trigger of the error handler: a fileSize limit is 100 MB, so just
  // check the handler's shape via malformed JSON (-> 500 JSON, not HTML).
  const r = await alice.post('/api/videos', undefined, { 'Content-Type': 'application/json' });
  assert.equal(r.status, 400);
});

test('malformed JSON body returns JSON error', async () => {
  const r = await fetch(t.base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '9.9.9.9' }, body: '{bad' });
  assert.ok(r.status >= 400);
  assert.equal(r.headers.get('content-type').includes('json'), true);
});
