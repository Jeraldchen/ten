const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

// VERCEL=1 makes the app trust X-Forwarded-For, so each request can come from
// its own "IP" and the per-IP sign-up limit doesn't get in the way.
let s;
before(async () => { s = await startServer({ VERCEL: '1' }, { latencyMs: 20 }); });
after(() => s.close());

test('simultaneous sign-ups never exceed 10 members', async () => {
  const results = await Promise.all(Array.from({ length: 15 }, (_, i) =>
    s.call('POST', '/api/register', {
      body: { username: `user${i}`, password: 'secret1', invite: 'let-me-in' },
      headers: { 'X-Forwarded-For': `10.0.0.${i}` },
    })));
  assert.equal(results.filter(r => r.status === 200).length, 10);
  assert.ok(results.filter(r => r.status !== 200).every(r => r.status === 403));
  assert.equal((await s.call('GET', '/api/me')).data.members, 10);
});

test('the per-IP sign-up limit kicks in', async () => {
  let last;
  for (let i = 0; i < 21; i++)
    last = await s.call('POST', '/api/register', { body: { username: 'x', invite: 'bad' }, headers: { 'X-Forwarded-For': '10.9.9.9' } });
  assert.equal(last.status, 429);
});
