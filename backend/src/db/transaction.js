const pool = require('./pool');

// Run fn(client, { rollback }) inside BEGIN … COMMIT on one pooled client.
//
//  - Resolves to fn's result once COMMIT has succeeded.
//  - fn may end the transaction early with `await rollback()` (e.g. before
//    sending a 4xx): ROLLBACK is sent at once, no COMMIT follows, and
//    withTransaction resolves to undefined whatever fn returns. Anything fn
//    does after rollback() runs outside the transaction (still on this client).
//  - fn must do ALL its queries on `client`, never pool.query() (or a helper
//    that uses the pool): waiting for a second connection while holding this
//    one deadlocks the pool once enough requests do it at once (every
//    connection held, each waiting for another). Follow-up reads after
//    rollback() go on `client` too. test/pool-deadlock-integration.test.js
//  - Any error (from fn, BEGIN or COMMIT) → ROLLBACK, then the same error is
//    rethrown.
//  - The client is released exactly once, in every path. If ROLLBACK itself
//    fails the connection may still be mid-transaction, so it is released
//    with that error: the pool destroys it instead of reusing it.
//  - If pool.connect() fails, its error is thrown and nothing is released.
async function withTransaction(fn) {
  const client = await pool.connect();
  let rolledBack = false;
  let brokenErr;
  const rollback = async () => {
    await client.query('ROLLBACK');
    rolledBack = true;
  };
  try {
    await client.query('BEGIN');
    const out = await fn(client, { rollback });
    if (rolledBack) return undefined;
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      brokenErr = rbErr;
    }
    throw err;
  } finally {
    client.release(brokenErr);
  }
}

module.exports = { withTransaction };
