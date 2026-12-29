// Golden (snapshot) assertions for API contract tests.
//
//   const g = golden(__filename);          // snapshots in test/golden/<name>.json
//   g.check('sessions.create', res);       // status + full JSON body, key order included
//   after(() => g.save());                 // writes the file only when UPDATE_GOLDEN=1
//
// The body is normalized first so a snapshot is stable from run to run:
//   - ISO timestamps become "<ts>" (null stays null, so nullness is still checked);
//   - server-made ids ('_' + 16 base64url chars) become "<gen:N>", numbered in
//     the order this file first meets them;
//   - values registered with g.label(value, 'name') become "<name>" wherever
//     they appear as a string, or as a number under an id-like key.
// The comparison is on JSON.stringify output, so key order is part of the
// contract. Re-record after an intended API change with:
//   UPDATE_GOLDEN=1 npm test -- test/golden-*.test.js   (then review the diff)
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const UPDATE = process.env.UPDATE_GOLDEN === '1';
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
const GEN_ID = /^_[A-Za-z0-9_-]{16}$/;
const ID_KEYS = new Set(['id', 'userId', 'keptPlanId', 'planId', 'activeId', 'exId', 'exerciseId']);

function golden(testFile) {
  const file = path.resolve(__dirname, '../golden', path.basename(testFile).replace(/\.test\.js$/, '.json'));
  const stored = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const recorded = {};
  const labels = new Map();
  const gen = new Map();

  function norm(v, key) {
    if (Array.isArray(v)) return v.map((x) => norm(x));
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v)) out[k] = norm(v[k], k);
      return out;
    }
    if (typeof v === 'string') {
      if (labels.has(v)) return `<${labels.get(v)}>`;
      if (ISO_TS.test(v)) return '<ts>';
      if (GEN_ID.test(v)) {
        if (!gen.has(v)) gen.set(v, `<gen:${gen.size + 1}>`);
        return gen.get(v);
      }
    }
    if (typeof v === 'number' && ID_KEYS.has(key) && labels.has(v)) return `<${labels.get(v)}>`;
    return v;
  }

  return {
    label(value, name) {
      labels.set(value, name);
    },
    normalize: (body) => norm(body),
    check(name, res, expectStatus) {
      if (expectStatus !== undefined) {
        assert.strictEqual(res.status, expectStatus, `${name}: status ${res.status}, body ${JSON.stringify(res.body)}`);
      }
      const actual = { status: res.status, body: norm(res.body) };
      assert.ok(!(name in recorded), `duplicate golden name ${name}`);
      recorded[name] = actual;
      if (UPDATE) return;
      assert.ok(name in stored, `no golden snapshot "${name}" in ${path.basename(file)}; record with UPDATE_GOLDEN=1`);
      assert.strictEqual(
        JSON.stringify(actual, null, 2),
        JSON.stringify(stored[name], null, 2),
        `golden mismatch: ${name}`,
      );
    },
    save() {
      if (!UPDATE) {
        const unused = Object.keys(stored).filter((k) => !(k in recorded));
        assert.deepStrictEqual(unused, [], `stale golden snapshots in ${path.basename(file)} (re-record)`);
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(recorded, null, 2) + '\n');
    },
  };
}

module.exports = { golden };
