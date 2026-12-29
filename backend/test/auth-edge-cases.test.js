// Auth edge cases: what requireAuth accepts and refuses, the frozen JWT
// payload, and the login rate limit at its PRODUCTION ceiling (10 per 15 min;
// this file runs in its own process, so it sets NODE_ENV before loading app).
// No DB: pool.query is mocked, so this runs anywhere.
const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-secret';
process.env.NODE_ENV = 'production'; // real login limit (auth-routes.test.js raises it)
const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { signToken } = require('../src/auth/tokens');

afterEach(() => mock.restoreAll());

const SECRET = process.env.JWT_SECRET;
const me = (authorization) => {
  const r = request(app).get('/api/auth/me');
  return authorization === undefined ? r : r.set('Authorization', authorization);
};
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

test('a valid token works; the body is exactly { username }', async () => {
  const res = await me(`Bearer ${signToken({ userId: 7, username: 'ann' })}`);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(JSON.stringify(res.body), '{"username":"ann"}');
});

for (const [name, header] of [
  ['no header', undefined],
  ['empty header', ''],
  ['"Bearer" with no token', 'Bearer'],
  ['"Bearer " with a blank token', 'Bearer '],
  ['lower-case scheme', `bearer ${signToken({ userId: 7, username: 'ann' })}`],
  ['Basic scheme', 'Basic YW5uOnB3'],
  ['two spaces before the token', `Bearer  ${signToken({ userId: 7, username: 'ann' })}`],
  ['garbage token', 'Bearer not.a.jwt'],
  ['expired token', `Bearer ${jwt.sign({ userId: 7, username: 'ann' }, SECRET, { expiresIn: -10 })}`],
  ['token signed with another secret', `Bearer ${jwt.sign({ userId: 7, username: 'ann' }, 'other-secret')}`],
  ['unsigned (alg none) token', `Bearer ${b64({ alg: 'none', typ: 'JWT' })}.${b64({ userId: 7, username: 'ann' })}.`],
  [
    'tampered payload',
    (() => {
      const [h, , s] = signToken({ userId: 7, username: 'ann' }).split('.');
      return `Bearer ${h}.${b64({ userId: 1, username: 'admin' })}.${s}`;
    })(),
  ],
  [
    'not-yet-valid token (nbf in the future)',
    `Bearer ${jwt.sign({ userId: 7, username: 'ann' }, SECRET, { notBefore: 3600 })}`,
  ],
]) {
  test(`401 { error: 'Unauthorized' } for ${name}`, async () => {
    const res = await me(header);
    assert.strictEqual(res.status, 401);
    assert.strictEqual(JSON.stringify(res.body), '{"error":"Unauthorized"}');
  });
}

test('every protected router refuses a missing token with the same 401', async () => {
  for (const url of [
    '/api/sessions',
    '/api/plans',
    '/api/exercises',
    '/api/friends',
    '/api/feed',
    '/api/leaderboard/strength',
  ]) {
    const res = await request(app).get(url);
    assert.strictEqual(res.status, 401, url);
    assert.deepStrictEqual(res.body, { error: 'Unauthorized' }, url);
  }
  const health = await request(app).get('/api/health');
  assert.deepStrictEqual([health.status, health.body], [200, { ok: true }]);
});

test('login: the JWT payload is frozen as { userId, username, iat, exp }, 30 days', async () => {
  const hash = await bcrypt.hash('pw', 4);
  mock.method(pool, 'query', async () => ({ rows: [{ id: 42, username: 'ann', password_hash: hash }] }));
  const res = await request(app).post('/api/auth/login').send({ username: 'ANN', password: 'pw' });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(Object.keys(res.body), ['token', 'username']);
  const payload = jwt.verify(res.body.token, SECRET);
  assert.deepStrictEqual(Object.keys(payload), ['userId', 'username', 'iat', 'exp']);
  assert.strictEqual(payload.userId, 42);
  assert.strictEqual(payload.username, 'ann');
  assert.strictEqual(payload.exp - payload.iat, 30 * 24 * 3600);
  assert.strictEqual(jwt.decode(res.body.token, { complete: true }).header.alg, 'HS256');
});

test('login: 400 for a missing username or password, before any DB query', async () => {
  const q = mock.method(pool, 'query', async () => {
    throw new Error('must not query');
  });
  for (const body of [{}, { username: 'ann' }, { password: 'pw' }, { username: '', password: 'pw' }]) {
    const res = await request(app).post('/api/auth/login').send(body);
    assert.strictEqual(res.status, 400, JSON.stringify(body));
    assert.deepStrictEqual(res.body, { error: 'username and password required' });
  }
  assert.strictEqual(q.mock.callCount(), 0);
});

test(
  'login: a non-string username should be a 400, not a 500',
  { todo: 'routes/auth.js calls username.toLowerCase() on any truthy value; a number gives 500 "Login failed" today' },
  async () => {
    mock.method(pool, 'query', async () => ({ rows: [] }));
    const res = await request(app).post('/api/auth/login').send({ username: 5, password: 'pw' });
    assert.strictEqual(res.status, 400);
  },
);

// Keep last: it uses up this process's login budget.
test('login rate limit: the 11th attempt in the window is 429; /me is not throttled', async () => {
  mock.method(pool, 'query', async () => ({ rows: [] }));
  // Earlier tests in this file already spent some attempts; spend the rest.
  let status = 0;
  let tries = 0;
  while (tries < 20) {
    const res = await request(app).post('/api/auth/login').send({ username: 'nobody', password: 'x' });
    tries++;
    status = res.status;
    if (status === 429) {
      assert.deepStrictEqual(res.body, { error: 'Too many attempts, try again later' });
      assert.ok(res.headers['ratelimit-limit'] || res.headers.ratelimit, 'standard RateLimit headers');
      break;
    }
    assert.ok([400, 401].includes(status), `unexpected ${status}`);
  }
  assert.strictEqual(status, 429, 'no 429 within 20 attempts');
  const res = await me(`Bearer ${signToken({ userId: 7, username: 'ann' })}`);
  assert.strictEqual(res.status, 200);
});
