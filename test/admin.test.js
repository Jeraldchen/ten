const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, videoForm, INVITE, ADMIN } = require('./helper');

let t, admin, alice, bob;
before(async () => {
  t = await start();
  admin = await t.member(ADMIN);
  alice = await t.member('alice');
  bob = await t.member('bob');
});
after(() => t.stop());

test('admin routes are admin-only', async () => {
  assert.equal((await t.client().get('/api/admin')).status, 401);
  assert.equal((await alice.get('/api/admin')).status, 403);
  assert.equal((await alice.put('/api/admin/invite', { code: 'abcd' })).status, 403);
  assert.equal((await alice.patch(`/api/admin/users/${bob.id}`, { bio: 'x' })).status, 403);
  assert.equal((await alice.del(`/api/admin/users/${bob.id}`)).status, 403);
});

test('admin sees overview, /api/me flags admin', async () => {
  assert.equal((await admin.get('/api/me')).json.user.isAdmin, true);
  const r = await admin.get('/api/admin');
  assert.equal(r.json.inviteCode, INVITE);
  assert.equal(r.json.users.length, 3);
  assert.equal(r.json.users.find(u => u.username === ADMIN).isAdmin, true);
});

test('changing the invite code takes effect immediately', async () => {
  assert.equal((await admin.put('/api/admin/invite', { code: 'ab' })).status, 400);
  assert.equal((await admin.put('/api/admin/invite', { code: 'x'.repeat(65) })).status, 400);
  assert.equal((await admin.put('/api/admin/invite', {})).status, 400);
  assert.equal((await admin.put('/api/admin/invite', { code: '  fresh-code  ' })).json.inviteCode, 'fresh-code');
  assert.equal((await admin.get('/api/admin')).json.inviteCode, 'fresh-code');
  const c = t.client();
  assert.equal((await c.post('/api/register', { username: 'zed', password: 'secret1', invite: INVITE })).status, 403);
  assert.equal((await c.post('/api/register', { username: 'zed', password: 'secret1', invite: 'fresh-code' })).status, 200);
  await admin.put('/api/admin/invite', { code: INVITE });
});

test('admin edits bio and username', async () => {
  const r = await admin.patch(`/api/admin/users/${alice.id}`, { bio: 'b'.repeat(200), username: 'alice2' });
  assert.equal(r.json.username, 'alice2');
  assert.equal(r.json.bio.length, 160);
  assert.equal((await alice.get('/api/me')).json.user.username, 'alice2');
  // same name is a no-op
  assert.deepEqual((await admin.patch(`/api/admin/users/${alice.id}`, { username: 'alice2' })).json, { id: alice.id });
});

test('rename validation', async () => {
  assert.equal((await admin.patch(`/api/admin/users/${bob.id}`, { username: '!!' })).status, 400);
  assert.equal((await admin.patch(`/api/admin/users/${bob.id}`, { username: 'ALICE2' })).status, 409);
  assert.equal((await admin.patch(`/api/admin/users/${bob.id}`, { username: 'BOSS' })).status, 400);
  assert.equal((await admin.patch(`/api/admin/users/${admin.id}`, { username: 'newboss' })).status, 400);
  assert.equal((await admin.patch('/api/admin/users/99999', { bio: 'x' })).status, 404);
});

test('rename with a non-string username is a 400, not a 500', async () => {
  assert.equal((await admin.patch(`/api/admin/users/${bob.id}`, { username: ['bobby'] })).status, 400);
  assert.equal((await admin.patch(`/api/admin/users/${bob.id}`, { username: { a: 1 } })).status, 400);
  assert.equal((await admin.patch(`/api/admin/users/${bob.id}`, { username: 12345 })).status, 400);
});

test('reset password: new password works, old one and sessions die', async () => {
  const r = await admin.patch(`/api/admin/users/${bob.id}`, { resetPassword: true });
  assert.match(r.json.newPassword, /^[a-z2-9]{10}$/);
  assert.equal((await bob.get('/api/me')).json.user, null); // logged out everywhere
  const c = t.client();
  assert.equal((await c.post('/api/login', { username: 'bob', password: 'secret1' })).status, 401);
  assert.equal((await c.post('/api/login', { username: 'bob', password: r.json.newPassword })).status, 200);
});

test('admin deletes a member and their stuff; cannot delete self', async () => {
  const v = await alice.post('/api/videos', videoForm('mine'));
  const fs = require('node:fs'), path = require('node:path');
  const file = path.join(__dirname, '..', v.json.url);
  assert.ok(fs.existsSync(file));
  await admin.post(`/api/videos/${v.json.id}/comments`, { body: 'hi' });
  assert.equal((await admin.del(`/api/admin/users/${alice.id}`)).status, 200);
  assert.ok(!fs.existsSync(file));
  assert.equal((await alice.get('/api/me')).json.user, null);
  assert.equal((await admin.get('/api/videos')).json.length, 0);
  assert.equal((await admin.del('/api/admin/users/99999')).status, 404);
  assert.equal((await admin.del(`/api/admin/users/${admin.id}`)).status, 400);
  assert.equal((await admin.del('/api/me')).status, 400);
});
