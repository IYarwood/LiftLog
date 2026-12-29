// Unit tests for db/transaction.js withTransaction(), with a fake client:
// no database is touched (pool.connect is replaced for the test).
const { test, beforeEach, after, describe } = require('node:test');
const assert = require('node:assert');

const pool = require('../src/db/pool');
const { withTransaction } = require('../src/db/transaction');

const realConnect = pool.connect;
let client;

// A fake client: logs every statement and release; `failOn` statements reject.
function fakeClient(failOn = {}) {
  const c = {
    sql: [],
    releases: [],
    query: async (text) => {
      c.sql.push(text);
      if (failOn[text]) throw failOn[text];
      return { rows: [], rowCount: 0 };
    },
    release: (err) => c.releases.push(err),
  };
  return c;
}
const useClient = (c) => {
  client = c;
  pool.connect = async () => client;
};

describe('withTransaction', () => {
  beforeEach(() => useClient(fakeClient()));
  after(async () => {
    pool.connect = realConnect;
    await pool.end();
  });

  test('BEGIN, fn, COMMIT; resolves to fn result; released once with no error', async () => {
    const out = await withTransaction(async (c) => {
      assert.strictEqual(c, client);
      await c.query('UPDATE x');
      return { id: 7 };
    });
    assert.deepStrictEqual(out, { id: 7 });
    assert.deepStrictEqual(client.sql, ['BEGIN', 'UPDATE x', 'COMMIT']);
    assert.deepStrictEqual(client.releases, [undefined]);
  });

  test('a falsy result (null, false) still commits', async () => {
    assert.strictEqual(await withTransaction(async () => null), null);
    assert.deepStrictEqual(client.sql, ['BEGIN', 'COMMIT']);
  });

  test('fn throws → ROLLBACK, the same error rethrown, released once', async () => {
    const boom = new Error('boom');
    await assert.rejects(
      withTransaction(async (c) => {
        await c.query('UPDATE x');
        throw boom;
      }),
      (e) => e === boom,
    );
    assert.deepStrictEqual(client.sql, ['BEGIN', 'UPDATE x', 'ROLLBACK']);
    assert.deepStrictEqual(client.releases, [undefined]);
  });

  test('COMMIT fails → ROLLBACK, COMMIT error rethrown', async () => {
    const commitErr = new Error('commit');
    useClient(fakeClient({ COMMIT: commitErr }));
    await assert.rejects(
      withTransaction(async () => 1),
      (e) => e === commitErr,
    );
    assert.deepStrictEqual(client.sql, ['BEGIN', 'COMMIT', 'ROLLBACK']);
    assert.deepStrictEqual(client.releases, [undefined]);
  });

  test('BEGIN fails → ROLLBACK attempted, fn never runs', async () => {
    const beginErr = new Error('begin');
    useClient(fakeClient({ BEGIN: beginErr }));
    let ran = false;
    await assert.rejects(
      withTransaction(async () => {
        ran = true;
      }),
      (e) => e === beginErr,
    );
    assert.strictEqual(ran, false);
    assert.deepStrictEqual(client.sql, ['BEGIN', 'ROLLBACK']);
    assert.deepStrictEqual(client.releases, [undefined]);
  });

  test('ROLLBACK fails too → original error rethrown, release(rollbackErr) destroys the client', async () => {
    const rbErr = new Error('rollback');
    useClient(fakeClient({ ROLLBACK: rbErr }));
    const boom = new Error('boom');
    await assert.rejects(
      withTransaction(async () => {
        throw boom;
      }),
      (e) => e === boom,
    );
    assert.deepStrictEqual(client.releases, [rbErr]);
  });

  test('rollback(): ROLLBACK at once, no COMMIT, resolves to undefined', async () => {
    const order = [];
    const out = await withTransaction(async (c, { rollback }) => {
      await c.query('UPDATE x');
      await rollback();
      order.push('after rollback');
      await c.query('SELECT y');
      return 'ignored';
    });
    assert.strictEqual(out, undefined);
    assert.deepStrictEqual(client.sql, ['BEGIN', 'UPDATE x', 'ROLLBACK', 'SELECT y']);
    assert.deepStrictEqual(order, ['after rollback']);
    assert.deepStrictEqual(client.releases, [undefined]);
  });

  test('an error after rollback() → ROLLBACK again (harmless), error rethrown, released once', async () => {
    const boom = new Error('boom');
    await assert.rejects(
      withTransaction(async (c, { rollback }) => {
        await rollback();
        throw boom;
      }),
      (e) => e === boom,
    );
    assert.deepStrictEqual(client.sql, ['BEGIN', 'ROLLBACK', 'ROLLBACK']);
    assert.deepStrictEqual(client.releases, [undefined]);
  });

  test('pool.connect fails → that error, nothing released', async () => {
    const connErr = new Error('connect');
    pool.connect = async () => {
      throw connErr;
    };
    let ran = false;
    await assert.rejects(
      withTransaction(async () => {
        ran = true;
      }),
      (e) => e === connErr,
    );
    assert.strictEqual(ran, false);
  });
});
