// Starts the app on a random port against a fresh temporary SQLite file.
// Call before anything else requires ../server (it reads env at load time).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// latencyMs adds a delay to every database call, like a hosted database
// (Turso) where each query is a network round trip. Races only show up then.
function startServer(env = {}, { latencyMs = 0 } = {}) {
  if (latencyMs) {
    const libsql = require('@libsql/client');
    const create = libsql.createClient;
    const wait = () => new Promise(r => setTimeout(r, latencyMs));
    libsql.createClient = opts => {
      const c = create(opts);
      for (const m of ['execute', 'batch']) {
        const orig = c[m].bind(c);
        c[m] = async (...a) => { await wait(); return orig(...a); };
      }
      return c;
    };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ten-test-'));
  Object.assign(process.env, { DB_PATH: path.join(dir, 'ten.db'), INVITE_CODE: 'let-me-in', ...env });
  delete process.env.BLOB_STORE_ID;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.TURSO_DATABASE_URL;
  const app = require('../server');
  return new Promise(resolve => {
    const server = app.listen(0, () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const call = async (method, url, { body, cookie, headers = {}, raw } = {}) => {
        const res = await fetch(base + url, {
          method,
          headers: {
            ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
            ...headers,
          },
          body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
        });
        const data = await res.json().catch(() => ({}));
        const setCookie = res.headers.get('set-cookie');
        return { status: res.status, data, headers: res.headers, cookie: setCookie && setCookie.split(';')[0] };
      };
      resolve({
        call,
        dbPath: process.env.DB_PATH,
        close: () => new Promise(r => server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); r(); })),
      });
    });
  });
}

module.exports = { startServer };
