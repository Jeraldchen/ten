const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { start, videoForm, ADMIN } = require('./helper');

let t, alice, bob, admin, video;
before(async () => {
  t = await start();
  admin = await t.member(ADMIN);
  alice = await t.member('alice');
  bob = await t.member('bob');
  const r = await alice.post('/api/videos', videoForm('v'));
  video = r.json;
});
after(async () => {
  fs.rmSync(path.join(__dirname, '..', video.url), { force: true });
  await t.stop();
});

test('like is idempotent, shows in feed, and can be undone', async () => {
  assert.equal((await bob.post(`/api/videos/${video.id}/like`)).json.likes, 1);
  assert.equal((await bob.post(`/api/videos/${video.id}/like`)).json.likes, 1);
  assert.equal((await alice.post(`/api/videos/${video.id}/like`)).json.likes, 2);
  const feed = await bob.get('/api/videos');
  assert.equal(feed.json[0].likes, 2);
  assert.equal(feed.json[0].liked, true);
  assert.equal((await bob.del(`/api/videos/${video.id}/like`)).json.likes, 1);
  assert.equal((await bob.get('/api/videos')).json[0].liked, false);
});

test('like needs login and an existing video', async () => {
  assert.equal((await t.client().post(`/api/videos/${video.id}/like`)).status, 401);
  assert.equal((await bob.post('/api/videos/999999/like')).status, 404);
  assert.equal((await bob.post('/api/videos/abc/like')).status, 404);
});

test('comments: add, list, edit, delete', async () => {
  const c = await bob.post(`/api/videos/${video.id}/comments`, { body: '  nice  ' });
  assert.equal(c.status, 200);
  assert.equal(c.json.body, 'nice');
  assert.equal(c.json.username, 'bob');
  assert.equal((await alice.get(`/api/videos/${video.id}/comments`)).json.length, 1);
  assert.equal((await alice.get('/api/videos')).json[0].comments, 1);

  const e = await bob.patch(`/api/comments/${c.json.id}`, { body: 'edited' });
  assert.equal(e.json.body, 'edited');
  assert.equal((await alice.patch(`/api/comments/${c.json.id}`, { body: 'x' })).status, 403);
  assert.equal((await admin.patch(`/api/comments/${c.json.id}`, { body: 'x' })).status, 403);
  assert.equal((await bob.patch(`/api/comments/${c.json.id}`, { body: '   ' })).status, 400);
  assert.equal((await bob.patch('/api/comments/999999', { body: 'x' })).status, 404);

  assert.equal((await alice.del(`/api/comments/${c.json.id}`)).status, 403);
  assert.equal((await bob.del(`/api/comments/${c.json.id}`)).status, 200);
  assert.equal((await bob.del(`/api/comments/${c.json.id}`)).status, 404);
});

test('admin may delete anyone’s comment', async () => {
  const c = await bob.post(`/api/videos/${video.id}/comments`, { body: 'rude' });
  assert.equal((await admin.del(`/api/comments/${c.json.id}`)).status, 200);
});

test('comment validation', async () => {
  assert.equal((await bob.post(`/api/videos/${video.id}/comments`, { body: '   ' })).status, 400);
  assert.equal((await bob.post(`/api/videos/${video.id}/comments`, {})).status, 400);
  assert.equal((await bob.post('/api/videos/999999/comments', { body: 'x' })).status, 404);
  assert.equal((await t.client().post(`/api/videos/${video.id}/comments`, { body: 'x' })).status, 401);
  const long = await bob.post(`/api/videos/${video.id}/comments`, { body: 'y'.repeat(900) });
  assert.equal(long.json.body.length, 500);
});

test('comments on a missing video list as empty', async () => {
  assert.deepEqual((await bob.get('/api/videos/999999/comments')).json, []);
});
