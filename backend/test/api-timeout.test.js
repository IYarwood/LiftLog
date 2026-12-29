// Unit tests for the frontend's request timeout (frontend/js/api.js, a browser
// ES module): a stalled request must fail like a network error, not hang.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js/api.js')).href);
const queueUrl = pathToFileURL(path.resolve(__dirname, '../../frontend/js/saveQueue.js')).href;

let realFetch;
beforeEach(async () => {
  realFetch = global.fetch;
  const store = new Map();
  global.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  global.window = { location: { href: '/' } };
  (await load()).setApiTimeout((await load()).DEFAULT_TIMEOUT_MS);
});
afterEach(() => {
  global.fetch = realFetch;
  delete global.localStorage;
  delete global.window;
});

// A fetch that never answers, but rejects with AbortError when aborted (as
// browsers do). Records the init it got.
function stalledFetch(calls = []) {
  return (url, init) => {
    calls.push({ url, init });
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('The operation was aborted.');
        e.name = 'AbortError';
        reject(e);
      });
    });
  };
}
const ok = (data) => ({ ok: true, status: 200, json: async () => data });

test('default timeout is about 15s', async () => {
  const { DEFAULT_TIMEOUT_MS } = await load();
  assert.strictEqual(DEFAULT_TIMEOUT_MS, 15000);
});

test('a stalled request times out with a network-like error (no status)', async () => {
  const { PATCH } = await load();
  const calls = [];
  global.fetch = stalledFetch(calls);
  const t0 = Date.now();
  await assert.rejects(PATCH('/sessions/s/exercises/e/sets/x', { reps: 5 }, { timeoutMs: 50 }), (err) => {
    assert.strictEqual(err.timeout, true);
    assert.strictEqual(err.name, 'TimeoutError');
    assert.strictEqual(err.status, undefined); // not a 4xx: the save queue retries it
    return true;
  });
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(calls[0].init.signal, 'fetch got an AbortSignal');
});

test('setApiTimeout changes the default for every call', async () => {
  const { GET, setApiTimeout } = await load();
  setApiTimeout(30);
  global.fetch = stalledFetch();
  await assert.rejects(GET('/sessions/active'), (err) => err.timeout === true);
});

test('a body that stalls after the headers also times out', async () => {
  const { GET } = await load();
  global.fetch = (url, init) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        new Promise((_, reject) =>
          init.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          }),
        ),
    });
  await assert.rejects(
    GET('/sessions', { timeoutMs: 40 }),
    (err) => err.timeout === true && err.status === undefined && err.responseStatus === 200,
  );
});

test('a slow-but-OK call within its limit succeeds; timer is cleared', async () => {
  const { GET } = await load();
  global.fetch = (url, init) => new Promise((resolve) => setTimeout(() => resolve(ok([1, 2])), 60));
  assert.deepStrictEqual(await GET('/sessions', { timeoutMs: 500 }), [1, 2]);
});

test('timeoutMs: 0 means no limit', async () => {
  const { GET } = await load();
  const calls = [];
  global.fetch = (url, init) => {
    calls.push(init);
    return Promise.resolve(ok({ a: 1 }));
  };
  assert.deepStrictEqual(await GET('/x', { timeoutMs: 0 }), { a: 1 });
  assert.strictEqual(calls[0].signal, undefined);
});

test('HTTP errors keep their status and body (not turned into timeouts)', async () => {
  const { PATCH } = await load();
  global.fetch = () => Promise.resolve({ ok: false, status: 409, json: async () => ({ code: 'already_finished' }) });
  await assert.rejects(PATCH('/sessions/s/finish', undefined, { timeoutMs: 1000 }), (err) => {
    assert.strictEqual(err.status, 409);
    assert.deepStrictEqual(err.body, { code: 'already_finished' });
    assert.notStrictEqual(err.timeout, true);
    return true;
  });
});

test('a plain network error is passed through unchanged', async () => {
  const { GET } = await load();
  global.fetch = () => Promise.reject(new TypeError('Load failed'));
  await assert.rejects(GET('/x'), (err) => err instanceof TypeError && !err.timeout);
});

test('save queue: a timed-out save is kept and retried, not dropped', async () => {
  const { PATCH } = await load();
  const { createSaveQueue } = await import(queueUrl);
  let stall = true;
  const sent = [];
  global.fetch = (url, init) => {
    if (stall) return stalledFetch()(url, init);
    sent.push(JSON.parse(init.body));
    return Promise.resolve(ok({ ok: true }));
  };
  const rejected = [];
  const q = createSaveQueue((t, fields) => PATCH(`/sets/${t.setId}`, fields, { timeoutMs: 30 }), 10_000, {
    onRejected: (...a) => rejected.push(a),
  });
  q.schedule('x', { setId: 'x' }, { reps: '8', weight: '135' });
  assert.strictEqual(await q.flushAll(), false); // timed out: still unsaved
  assert.deepStrictEqual(q.pendingFields('x'), { reps: '8', weight: '135' });
  assert.strictEqual(rejected.length, 0); // not treated as permanent
  stall = false;
  assert.strictEqual(await q.flushAll(), true);
  assert.deepStrictEqual(sent, [{ reps: '8', weight: '135' }]);
});

test('an HTTP error whose body stalls keeps its status (not a TimeoutError)', async () => {
  const { PATCH } = await load();
  global.fetch = (url, init) =>
    Promise.resolve({
      ok: false,
      status: 409,
      json: () =>
        new Promise((_, reject) =>
          init.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          }),
        ),
    });
  await assert.rejects(PATCH('/sessions/s/finish', undefined, { timeoutMs: 40 }), (err) => {
    assert.strictEqual(err.status, 409);
    assert.strictEqual(err.body, null);
    assert.notStrictEqual(err.timeout, true);
    return true;
  });
});
