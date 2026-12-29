// Pure superset rules (no DB): backend/src/db/supersets.js and the plan
// validator's grouping.
const { test } = require('node:test');
const assert = require('node:assert');
const { supersetFixes, parseSupersetMap } = require('../src/db/supersets');
const { parsePlan, numberGroups } = require('../src/validation/plan');

const rows = (spec) => spec.map((g, i) => ({ id: 'e' + i, superset_id: g }));
const fixes = (spec) => Object.fromEntries(supersetFixes(rows(spec), () => 'NEW'));

test('supersetFixes: valid groups are left alone', () => {
  assert.deepStrictEqual(fixes([null, 'a', 'a', null, 'b', 'b', 'b']), {});
});
test('supersetFixes: a group of one goes back to null', () => {
  assert.deepStrictEqual(fixes(['a', null, 'b', 'b']), { e0: null });
  assert.deepStrictEqual(fixes(['a', 'b', 'b', 'a']), { e0: null, e3: null });
});
test('supersetFixes: the same id in two separate runs becomes two groups', () => {
  assert.deepStrictEqual(fixes(['a', 'a', null, 'a', 'a']), { e3: 'NEW', e4: 'NEW' });
});

test('parseSupersetMap: contiguous groups, singles dropped, errors', () => {
  const ids = ['x', 'y', 'z', 'w'];
  const m = parseSupersetMap({ x: 'g', y: 'g', w: 'h' }, ids);
  assert.deepStrictEqual(
    [...m.map],
    [
      ['x', 'g'],
      ['y', 'g'],
      ['z', null],
      ['w', null],
    ],
  );
  assert.strictEqual(parseSupersetMap({ x: 'g', z: 'g' }, ids).code, 'superset_split');
  assert.strictEqual(parseSupersetMap({ q: 'g' }, ids).code, 'order_mismatch');
  assert.ok(parseSupersetMap({ x: 5 }, ids).error);
  assert.ok(parseSupersetMap(null, ids).error);
  assert.deepStrictEqual([...parseSupersetMap({}, ids).map.values()], [null, null, null, null]);
});

test('numberGroups: neighbours with the same key, numbered in order', () => {
  assert.deepStrictEqual(numberGroups(['a', 'a', null, 'b', 'b', 'b', 'c', 'a', 'a']), [
    1,
    1,
    null,
    2,
    2,
    2,
    null,
    3,
    3,
  ]);
});
test('parsePlan: superset only on linked exercises; bad value refused', () => {
  const { plan } = parsePlan({
    kind: 'routine',
    name: 'R',
    exercises: [
      { name: 'dips', sets: 3, reps: 10, superset: 1 },
      { name: 'push-up', sets: 3, reps: 10, superset: 1 },
      { name: 'row', sets: 3, reps: 8, superset: 2 },
    ],
  });
  assert.deepStrictEqual(
    plan.exercises.map((e) => e.superset),
    [1, 1, undefined],
  );
  assert.ok(
    parsePlan({ kind: 'routine', name: 'R', exercises: [{ name: 'a', sets: 1, reps: 1, superset: [] }] }).error,
  );
});
