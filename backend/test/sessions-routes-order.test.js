// Pins the sessions router's route table: every method + path, in
// registration order. Express matches routes in that order, so a param route
// (/:id) moved above a specific one (/active) would swallow it. Written before
// the routes/sessions.js -> routes/sessions/ split (REFACTOR_PLAN step 9) and
// must stay unchanged by it. No DB needed.
const { test } = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const app = require('../src/app');
const sessionsRouter = require('../src/routes/sessions');

const EXPECTED = [
  'GET /',
  'GET /active',
  'GET /:id',
  'POST /',
  'PATCH /:id/finish',
  'DELETE /:id',
  'POST /:id/exercises',
  'PUT /:id/exercises/order',
  'POST /:id/exercises/:exId/swap',
  'DELETE /:id/exercises/:exId',
  'POST /:id/exercises/:exId/sets',
  'PATCH /:id/exercises/:exId/sets/:setId',
  'DELETE /:id/exercises/:exId/sets/:setId',
];

// The router's stack as "METHOD path" lines. A layer without a route (a
// router.use middleware or sub-router) is listed as "USE <name>" so one added
// in between is caught too.
function routeTable(router) {
  return router.stack.map((layer) => {
    if (!layer.route) return `USE ${layer.name}`;
    const methods = Object.keys(layer.route.methods)
      .filter((m) => layer.route.methods[m])
      .map((m) => m.toUpperCase());
    return `${methods.join(',')} ${layer.route.path}`;
  });
}

test('sessions routes are registered in the same order', () => {
  assert.deepStrictEqual(routeTable(sessionsRouter), EXPECTED);
});

test('each sessions route has exactly one handler', () => {
  for (const layer of sessionsRouter.stack) {
    assert.ok(layer.route, `unexpected middleware layer ${layer.name}`);
    assert.strictEqual(layer.route.stack.length, 1, `${layer.route.path} handler count`);
    assert.strictEqual(typeof layer.route.stack[0].handle, 'function');
  }
});

test('app mounts that router at /api/sessions', () => {
  const mount = app._router.stack.find((l) => l.handle === sessionsRouter);
  assert.ok(mount, 'sessions router not mounted');
  assert.ok(mount.regexp.test('/api/sessions'));
  assert.ok(mount.regexp.test('/api/sessions/abc/finish'));
});
