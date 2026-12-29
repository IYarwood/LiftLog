// The shared _test DB guard (test/helpers/db.js) must skip, and makeUser must
// refuse, whenever DATABASE_URL names anything other than a *_test database.
// Each case runs in a child process with a fake URL, so nothing connects.
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const helper = path.resolve(__dirname, 'helpers/db.js');

function probe(url) {
  const code = `
    const h = require(${JSON.stringify(helper)});
    h.makeUser('zz_guard_probe').then(
      () => console.log(JSON.stringify({ skip: h.skip, dbName: h.dbName, made: true })),
      (e) => console.log(JSON.stringify({ skip: h.skip, dbName: h.dbName, made: false, err: e.message })));`;
  const out = execFileSync(process.execPath, ['-e', code], {
    env: { ...process.env, DATABASE_URL: url, PGCONNECT_TIMEOUT: '1' },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim().split('\n').pop());
}

for (const url of [
  'postgresql://u:p@127.0.0.1:1/liftlog',
  'postgresql://u:p@127.0.0.1:1/liftlog_test_old',
  'postgresql://u:p@127.0.0.1:1/test',
  'not a url',
]) {
  test(`guard skips and makeUser refuses for ${JSON.stringify(url)}`, () => {
    const r = probe(url);
    assert.ok(typeof r.skip === 'string' && r.skip.includes('not a *_test database'), r.skip);
    assert.strictEqual(r.made, false);
    assert.match(r.err, /^refusing to touch the DB/);
  });
}

test('guard allows a *_test database', () => {
  const r = probe('postgresql://u:p@127.0.0.1:1/liftlog_test');
  assert.strictEqual(r.skip, false);
  assert.strictEqual(r.dbName, 'liftlog_test');
  // It got past the guard and failed only on connecting to the fake port.
  assert.strictEqual(r.made, false);
  assert.doesNotMatch(r.err, /refusing/);
});
