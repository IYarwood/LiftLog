// Local stand-in for prod's Caddy + PM2 pair, for the e2e suite: one HTTP
// server on a random free port on 127.0.0.1 that serves frontend/ as static
// files (HTML no-cache, like deploy/Caddyfile.liftlog) and mounts the real
// Express app for /api. It uses backend/.env, and refuses to start unless
// DATABASE_URL names a *_test database (backend/test/helpers/db.js).
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const backendRequire = createRequire(path.join(ROOT, 'backend/package.json'));

function start() {
  const db = require(path.join(ROOT, 'backend/test/helpers/db.js'));
  db.assertTestDb();
  process.env.NODE_ENV = 'test'; // raise the login rate limit
  const express = backendRequire('express');
  const api = require(path.join(ROOT, 'backend/src/app'));
  const pool = require(path.join(ROOT, 'backend/src/db/pool'));

  const web = express();
  web.use((req, res, next) => (req.path.startsWith('/api/') ? api(req, res, next) : next()));
  web.use(
    express.static(path.join(ROOT, 'frontend'), {
      setHeaders(res, file) {
        if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );
  return new Promise((resolve) => {
    const server = web.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}`;
      resolve({ url, pool, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

module.exports = { start, ROOT, backendRequire };
