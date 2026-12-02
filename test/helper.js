// Shared test harness: boots the real Express app in-process against a temp
// SQLite file and gives each test a tiny cookie-keeping HTTP client.
// Setting VERCEL makes the app trust X-Forwarded-For, so each client can pose
// as a different IP and the in-memory rate limits don't couple unrelated tests.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const INVITE = 'test-invite';
const ADMIN = 'boss';

async function start(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ten-test-'));
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'test.db'), INVITE_CODE: INVITE, ADMIN_USERNAME: ADMIN, VERCEL: '1',
  }, env);
  const app = require('../server');
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let ipCounter = 0;

  // A client with its own cookie jar and its own fake IP.
  function client() {
    let cookie = '';
    const ip = `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
    async function call(method, url, body, headers = {}) {
      const opts = { method, headers: { 'X-Forwarded-For': ip, ...headers } };
      if (cookie && !('Cookie' in headers)) opts.headers.Cookie = cookie;
      if (body instanceof FormData) opts.body = body;
      else if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
      const res = await fetch(base + url, opts);
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.startsWith('sid=;') ? '' : set.split(';')[0];
      const text = await res.text();
      let json; try { json = JSON.parse(text); } catch { json = undefined; }
      return { status: res.status, headers: res.headers, text, json };
    }
    return {
      ip, get cookie() { return cookie; },
      get: (u, h) => call('GET', u, undefined, h), post: (u, b, h) => call('POST', u, b, h),
      patch: (u, b, h) => call('PATCH', u, b, h), put: (u, b, h) => call('PUT', u, b, h),
      del: (u, h) => call('DELETE', u, undefined, h),
    };
  }
  async function member(username, password = 'secret1') {
    const c = client();
    const r = await c.post('/api/register', { username, password, invite: INVITE });
    if (r.status !== 200) throw new Error(`register ${username} failed: ${r.status} ${r.text}`);
    c.id = r.json.id; c.username = username;
    return c;
  }
  const stop = () => new Promise(r => server.close(r));
  return { base, client, member, stop, app };
}

// A tiny valid-enough "video" upload for the local multer path.
function videoForm(caption = 'hi', type = 'video/mp4', name = 'a.mp4') {
  const f = new FormData();
  f.append('caption', caption);
  f.append('video', new Blob([Buffer.from('not really a video')], { type }), name);
  return f;
}

module.exports = { start, videoForm, INVITE, ADMIN };
