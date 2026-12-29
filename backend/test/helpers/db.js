// Shared setup for integration tests that hit the real test DB.
//
// Requiring this file loads backend/.env and sets a default JWT_SECRET. It
// exports `skip`, which is false only when DATABASE_URL names a database
// ending in "_test" (e.g. liftlog_test). Pass it to describe(..., { skip }) so
// a run pointed at any other DB (prod!) skips instead of writing to it.
// makeUser() refuses to run at all outside a *_test DB.
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL).pathname.slice(1);
  } catch {
    return '';
  }
})();
const isTestDb = /_test$/.test(dbName);
const skip = isTestDb ? false : `DATABASE_URL is not a *_test database (got "${dbName}")`;

function assertTestDb() {
  if (!isTestDb) throw new Error(`refusing to touch the DB: ${skip}`);
}

// Insert a throwaway user (password_hash 'x', so it cannot log in) and return
// { id, username, token } with a real signed JWT. Callers delete their users
// in after() (sessions, plans and friendships cascade).
async function makeUser(username) {
  assertTestDb();
  const pool = require('../../src/db/pool');
  const { signToken } = require('../../src/auth/tokens');
  const r = await pool.query("INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING id", [username]);
  const id = r.rows[0].id;
  return { id, username, token: signToken({ userId: id, username }) };
}

module.exports = { dbName, isTestDb, skip, assertTestDb, makeUser };
