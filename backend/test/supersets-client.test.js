// Tests for the frontend's superset helpers (frontend/js/supersets.js), the
// plan helpers that know about supersets (frontend/js/plans.js: carry weight
// on save, finish prune, plan lines, the typed-line parser) and the share
// card's superset block (frontend/js/shareCard.js).
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = (f) => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js', f)).href);
const ex = (id, g, sets = []) => ({ id, name: id.toUpperCase(), supersetId: g, sets });
const ids = (list) => list.map((e) => e.id).join(',');
const groups = (list) => list.map((e) => e.supersetId ?? '-').join(',');

test('supersetUnits: runs of 2+ neighbours are one unit; a lone or split id is not', async () => {
  const { supersetUnits } = await load('supersets.js');
  const u = supersetUnits([ex('a', 'g'), ex('b', 'g'), ex('c', null), ex('d', 'h'), ex('e', 'g')]);
  assert.deepStrictEqual(
    u.map((x) => [x.group, ids(x.exercises)]),
    [
      ['g', 'a,b'],
      [null, 'c'],
      [null, 'd'],
      [null, 'e'],
    ],
  );
});

test('normalizeGroups matches the server rules', async () => {
  const { normalizeGroups } = await load('supersets.js');
  const l = [ex('a', 'g'), ex('b', 'g'), ex('c', null), ex('d', 'g'), ex('e', 'g'), ex('f', 'x')];
  normalizeGroups(l, () => 'NEW');
  assert.strictEqual(groups(l), 'g,g,-,NEW,NEW,-');
});

test('link / unlink / split / move as one unit / insert after a unit', async () => {
  const s = await load('supersets.js');
  let l = [ex('a', null), ex('b', null), ex('c', null), ex('d', null)];
  assert.ok(s.linkWithNext(l, 'a', 'g1'));
  assert.strictEqual(groups(l), 'g1,g1,-,-');
  assert.ok(s.linkWithNext(l, 'b', 'zz')); // a superset + the next exercise = one group of 3
  assert.strictEqual(groups(l), 'g1,g1,g1,-');
  assert.deepStrictEqual(s.supersetMap(l), { a: 'g1', b: 'g1', c: 'g1' });
  assert.ok(s.unlinkBefore(l, 'c', 'g2')); // cut between b and c: c is alone again
  assert.strictEqual(groups(l), 'g1,g1,-,-');
  l = s.moveUnit(l, 'b', 1); // the pair moves down past c as a block
  assert.strictEqual(ids(l), 'c,a,b,d');
  assert.strictEqual(s.moveUnit(l, 'a', 1) && ids(s.moveUnit(l, 'a', 1)), 'c,d,a,b');
  assert.strictEqual(s.moveUnit(l, 'c', -1), null);
  const at = s.insertAfterUnit(l, 'a', ex('n', 'g1'));
  assert.deepStrictEqual([at, ids(l)], [3, 'c,a,b,n,d']);
  s.splitGroup(l, 'g1');
  assert.strictEqual(groups(l), '-,-,-,-,-');
});

test('rounds: set n of each exercise; uneven sets make a half round; done = all saved', async () => {
  const { supersetRounds, roundDone } = await load('supersets.js');
  const r = supersetRounds([
    ex('a', 'g', [
      { id: 1, savedAt: 'x' },
      { id: 2, savedAt: null },
      { id: 3, savedAt: null },
    ]),
    ex('b', 'g', [
      { id: 4, savedAt: 'x' },
      { id: 5, savedAt: 'x' },
    ]),
  ]);
  assert.strictEqual(r.length, 3);
  assert.deepStrictEqual(
    r.map((x) => [roundDone(x), x.half]),
    [
      [true, false],
      [false, false],
      [false, true],
    ],
  );
  assert.strictEqual(r[2].cells[1], null);
});

test('carryWeight: previous round of the same exercise, typed or saved; else null', async () => {
  const { carryWeight, roundCell } = await load('supersets.js');
  const e = ex('a', 'g', [{ weight: 135 }, { weight: '155' }, { weight: '' }, { weight: 0 }]);
  assert.deepStrictEqual(
    [0, 1, 2, 3, 4].map((i) => carryWeight(e, i)),
    [null, 135, 155, null, null],
  );
  assert.deepStrictEqual(
    [roundCell({ reps: 8, weight: 135 }), roundCell({ reps: 10, weight: 0 }), roundCell(null)],
    ['8 × 135', '10', '—'],
  );
});

test('setSaveValues: a blank weight takes the carried weight, only for a row with reps', async () => {
  const { setSaveValues } = await load('plans.js');
  assert.deepStrictEqual(setSaveValues({ reps: '8', weight: '' }, 135), { reps: 8, weight: 135 });
  assert.deepStrictEqual(setSaveValues({ reps: '8', weight: '155' }, 135), { reps: 8, weight: 155 });
  assert.strictEqual(setSaveValues({ reps: '', weight: '' }, 135), null); // blank row: still nothing
  assert.deepStrictEqual(setSaveValues({ reps: '', weight: '', targetReps: 10, targetWeight: 100 }, 135), {
    reps: 10,
    weight: 135,
  });
  assert.deepStrictEqual(setSaveValues({ reps: '8', weight: '' }), { reps: 8, weight: 0 }); // unchanged without carry
});

test('finishedCopy: a superset emptied down to one exercise is no longer one', async () => {
  const { finishedCopy } = await load('plans.js');
  const t = { targetReps: 10, targetWeight: null };
  const out = finishedCopy({
    id: 's',
    exercises: [
      ex('a', 'g', [{ id: 1, reps: 10, weight: 0, savedAt: 'x' }]),
      ex('b', 'g', [{ id: 2, reps: '', weight: '', savedAt: null, ...t }]), // untouched planned row → gone
      ex('c', 'h', [{ id: 3, reps: 5, weight: 100, savedAt: 'x' }]),
      ex('d', 'h', [{ id: 4, reps: 5, weight: 100, savedAt: 'x' }]),
    ],
  });
  assert.deepStrictEqual(
    out.exercises.map((e) => [e.id, e.supersetId ?? null]),
    [
      ['a', null],
      ['c', 'h'],
      ['d', 'h'],
    ],
  );
});

test('plan lines: one line per superset, "3 × 10 + 10"', async () => {
  const { planLines, fmtSupersetTarget } = await load('plans.js');
  const lines = planLines([
    { name: 'Dips', sets: 3, reps: 10, weight: null, superset: 1 },
    { name: 'Push-Up', sets: 3, reps: 10, weight: null, superset: 1 },
    { name: 'Barbell Row', sets: 4, reps: 8, weight: 135 },
  ]);
  assert.deepStrictEqual(lines, [
    { name: 'Dips + Push-Up', target: '3 × 10 + 10', superset: true },
    { name: 'Barbell Row', target: '4 × 8 @ 135 lb', superset: false },
  ]);
  // the weight sits next to its own exercise; none (null) prints nothing, never "BW"
  assert.strictEqual(
    fmtSupersetTarget([
      { sets: 4, reps: 8, weight: 135 },
      { sets: 4, reps: 8, weight: null },
    ]),
    '4 × 8 @ 135 + 8',
  );
  assert.strictEqual(
    fmtSupersetTarget([
      { sets: 3, reps: 10, weight: '' },
      { sets: 3, reps: 12, weight: 25 },
    ]),
    '3 × 10 + 12 @ 25',
  );
  assert.strictEqual(
    fmtSupersetTarget([
      { sets: 3, reps: 10 },
      { sets: 2, reps: 12 },
    ]),
    '3 × 10 + 2 × 12',
  );
});

test('parsePlanLine: both superset spellings, single exercises, library matching, refusals', async () => {
  const { parsePlanLine } = await load('plans.js');
  const lib = ['Dips', 'Push-Up', 'Bench Press', 'Barbell Row'];
  const p = (t) => {
    const r = parsePlanLine(t, lib);
    return r && [r.superset, r.exercises.map((e) => [e.name, e.sets, e.reps, e.weight])];
  };
  const dipsPush = [
    true,
    [
      ['Dips', 3, 10, null],
      ['Push-Up', 3, 10, null],
    ],
  ];
  assert.deepStrictEqual(p('Dips + Push-Up 3 × 10 + 10'), dipsPush);
  assert.deepStrictEqual(p('Dips 3x10 + Pushups 3x10'), dipsPush);
  assert.deepStrictEqual(p('dips + push ups 3x10'), dipsPush);
  assert.deepStrictEqual(p('Bench Press + Barbell Row 4 x 8 + 10 @ 135 + 135'), [
    true,
    [
      ['Bench Press', 4, 8, 135],
      ['Barbell Row', 4, 10, 135],
    ],
  ]);
  assert.deepStrictEqual(p('Dips 3x10 @ 25 + Push-Up 3x12'), [
    true,
    [
      ['Dips', 3, 10, 25],
      ['Push-Up', 3, 12, null],
    ],
  ]);
  // different set counts: one rounds count, the larger — so the editor, the stored sets and the line agree
  assert.deepStrictEqual(p('Dips 3x10 + Pushups 4x12'), [
    true,
    [
      ['Dips', 4, 10, null],
      ['Push-Up', 4, 12, null],
    ],
  ]);
  assert.deepStrictEqual(p('Bench Press 4x8 @ 135'), [false, [['Bench Press', 4, 8, 135]]]);
  assert.deepStrictEqual(p('front squat 5x5'), [false, [['front squat', 5, 5, null]]]);
  for (const bad of [
    'Bench',
    '',
    'Dips 3x0',
    'Dips 21x10',
    'Dips + Dips 3x10',
    'Bench Press 4x8 + 10',
    'Dips + Push-Up 3x10 + 10 + 10',
  ]) {
    assert.strictEqual(parsePlanLine(bad, lib), null, bad);
  }
});

test('share card: a superset gets a group, a rail, round numbers, dashes and the key entry', async () => {
  const { buildShareModel, layoutCard, COLORS } = await load('shareCard.js');
  const S = (...p) => p.map(([w, r]) => ({ weight: w, reps: r, savedAt: 'x' }));
  const sess = {
    id: 'w',
    startedAt: '2026-12-03T18:00:00',
    finishedAt: '2026-12-03T18:46:00',
    exercises: [
      { name: 'Bench Press', supersetId: 'g', sets: S([135, 8], [135, 8], [155, 8], [155, 6]) },
      { name: 'Barbell Row', supersetId: 'g', sets: S([135, 10], [135, 10], [135, 10], [135, 10]) },
      { name: 'Overhead Press', sets: S([95, 8], [95, 8]) },
      { name: 'Dips', supersetId: 'h', sets: S([25, 10]) },
      { name: 'Push-Up', supersetId: 'h', sets: [{ weight: null, reps: null }] }, // empty → off the card, so Dips is alone
    ],
  };
  const model = buildShareModel(sess, [], 'u', new Date('2026-12-04T12:00:00'));
  assert.deepStrictEqual(
    model.exercises.map((e) => [e.name, e.group]),
    [
      ['Bench Press', 1],
      ['Barbell Row', 1],
      ['Overhead Press', undefined],
      ['Dips', undefined],
    ],
  );
  const measure = (t, font) => String(t).length * (parseFloat(/([\d.]+)px/.exec(font)[1]) * 0.55);
  const L = layoutCard(model, measure);
  const texts = L.items.filter((i) => i.kind === 'text').map((i) => i.text);
  assert.ok(texts.includes('superset · 4 rounds'));
  assert.ok(
    ['1', '2', '3', '4'].every((n) => texts.includes(n)),
    'round numbers',
  );
  assert.ok(texts.includes('superset'), 'key entry');
  assert.strictEqual(
    L.items.filter((i) => i.kind === 'rect' && i.color === COLORS.link && i.w === 8).length,
    1,
    'one rail',
  );
  assert.strictEqual(L.items.filter((i) => i.kind === 'line' && i.dash).length, 1, 'one dashed divider');
  // no superset → no key entry, no rail (the card is as before)
  const plain = layoutCard(buildShareModel({ ...sess, exercises: sess.exercises.slice(2, 3) }, [], 'u'), measure);
  assert.ok(!plain.items.some((i) => i.kind === 'text' && i.text === 'superset'));
  assert.ok(!plain.items.some((i) => i.color === COLORS.link));
});

test('#9 parsed superset with uneven counts formats as one line (no per-exercise fallback)', async () => {
  const { parsePlanLine, fmtSupersetTarget } = await load('plans.js');
  const r = parsePlanLine('Dips 3x10 + Pushups 4x12', ['Dips', 'Push-Up']);
  assert.strictEqual(fmtSupersetTarget(r.exercises), '4 × 10 + 12');
});

test('live card target uses the same parts as the plan line', async () => {
  const { supersetParts } = await load('plans.js');
  assert.strictEqual(
    supersetParts([
      { reps: 8, weight: 135 },
      { reps: 8, weight: null },
    ]),
    '8 @ 135 + 8',
  );
  assert.strictEqual(supersetParts([{ reps: 10, weight: null }, null]), '10 + —');
});

test('#3 carryFills: reps typed + blank weight gets the placeholder weight; computed before writing', async () => {
  const { carryFills } = await load('supersets.js');
  const sets = (...r) =>
    r.map(([reps, weight, savedAt = null], i) => ({ id: 's' + i + reps + weight, reps, weight, savedAt }));
  const list = [
    ex('a', 'g', sets([10, 135, 'x'], ['8', ''], ['8', ''], ['', ''])),
    ex('b', 'g', sets([10, 0, 'x'], ['10', ''])),
    ex('c', null, sets([5, 100, 'x'], ['5', ''])), // not a superset: untouched
  ];
  const f = carryFills(list);
  // a: round 2 gets 135; round 3's placeholder was blank (round 2 had no weight yet) → nothing; b: prev weight 0 → nothing
  assert.deepStrictEqual(
    f.map((x) => [x.exId, x.weight]),
    [['a', 135]],
  );
});

test('#3 save and finish agree on planned rows: carry beats the target for both', async () => {
  const { setSaveValues } = await load('plans.js');
  const { carryFills } = await load('supersets.js');
  const planned = { id: 'p', reps: '8', weight: '', savedAt: null, targetReps: 10, targetWeight: 100 };
  const list = [
    ex('a', 'g', [{ id: 'q', reps: 8, weight: 135, savedAt: 'x', targetReps: 10, targetWeight: 100 }, planned]),
    ex('b', 'g', []),
  ];
  assert.deepStrictEqual(carryFills(list), [{ exId: 'a', setId: 'p', weight: 135 }]);
  assert.deepStrictEqual(setSaveValues(planned, 135), { reps: 8, weight: 135 });
});

test('#4 roundOffset: a replacement starts at a later round, lined up with its partner', async () => {
  const { supersetRounds, supersetRoundCount, roundDone } = await load('supersets.js');
  const partner = ex('p', 'g', [
    { id: 1, savedAt: 'x' },
    { id: 2, savedAt: 'x' },
    { id: 3, savedAt: null },
  ]);
  const repl = { ...ex('r', 'g', [{ id: 4, savedAt: null }]), roundOffset: 2 };
  assert.strictEqual(supersetRoundCount([partner, repl]), 3);
  const r = supersetRounds([partner, repl]);
  assert.deepStrictEqual(
    r.map((x) => x.cells.map((c) => c && c.set.id)),
    [
      [1, null],
      [2, null],
      [3, 4],
    ],
  );
  assert.deepStrictEqual(r.map(roundDone), [true, true, false]);
  assert.strictEqual(r[2].cells[1].k, 0, 'set index of the replacement for carry');
});

test('#8 round count drives the rows a linked exercise gets', async () => {
  const { supersetRoundCount } = await load('supersets.js');
  assert.strictEqual(supersetRoundCount([ex('a', 'g', [{}, {}, {}]), ex('b', 'g', [{}])]), 3);
});

test('#6 index.html: reorder / link / unlink / split / reorder toggle wait for a "+ superset" POST (ssBusy)', () => {
  const html = require('node:fs').readFileSync(path.resolve(__dirname, '../../frontend/index.html'), 'utf8');
  for (const fn of [
    'moveExercise(exId, dir)',
    'linkNext(exId)',
    'unlinkAt(exId)',
    'splitSuperset(gid)',
    'toggleReorder()',
  ]) {
    const i = html.indexOf('function ' + fn);
    assert.ok(i > 0, fn);
    assert.match(html.slice(i, i + 200), /ssBusy\) return/, fn);
  }
  // FINISH writes the carried weights before it flushes the queue
  assert.ok(html.indexOf('carryFills(sess.exercises)') < html.indexOf('await setSaves.flushAll()) &&'));
});

test('share card: a late-joining member (offset) starts in its round column', async () => {
  const { buildShareModel, layoutCard } = await load('shareCard.js');
  const S = (...p) => p.map(([w, r]) => ({ weight: w, reps: r, savedAt: 'x' }));
  const model = buildShareModel(
    {
      id: 'w',
      startedAt: '2026-12-03T18:00:00',
      finishedAt: '2026-12-03T18:30:00',
      exercises: [
        { name: 'Push-Up', supersetId: 'g', sets: S([0, 10], [0, 10], [0, 10]) },
        { name: 'Bench Dips', supersetId: 'g', roundOffset: 2, sets: S([0, 12]) },
      ],
    },
    [],
    'u',
  );
  assert.strictEqual(model.exercises[1].offset, 2);
  const measure = (t, font) => String(t).length * (parseFloat(/([\d.]+)px/.exec(font)[1]) * 0.55);
  const L = layoutCard(model, measure);
  const xs = (txt) => L.items.filter((i) => i.kind === 'text' && i.text === txt).map((i) => Math.round(i.x));
  const round3 = xs('3')[0]; // the "3" over the third column
  assert.ok(xs('×12').includes(round3), 'Bench Dips set 1 sits under round 3');
});

test('round 2 #1: any change of group drops a local roundOffset (link, unlink, split, normalize)', async () => {
  const s = await load('supersets.js');
  const mk = () => [{ ...ex('a', 'g', [{}]), roundOffset: 2 }, ex('b', 'g', [{}, {}, {}]), ex('c', null)];
  let l = mk();
  s.splitGroup(l, 'g');
  assert.strictEqual(l[0].roundOffset, undefined, 'split');
  l = mk();
  s.unlinkBefore(l, 'b', 'n'); // a left alone → normalized to none
  assert.strictEqual(l[0].roundOffset, undefined, 'unlink');
  l = mk();
  s.linkWithNext(l, 'b', 'n'); // same group kept → offset kept
  assert.strictEqual(l[0].roundOffset, 2, 'link keeping its group keeps it');
  l = [{ ...ex('a', 'h', [{}]), roundOffset: 2 }, ex('b', 'g', [{}])];
  s.linkWithNext(l, 'a', 'n');
  assert.deepStrictEqual([l[0].supersetId, l[0].roundOffset], ['n', undefined], 'two lone ids → a new group');
  l = [ex('x', 'h', [{}]), { ...ex('a', 'g', [{}]), roundOffset: 2 }, ex('b', 'g', [{}])];
  s.linkWithNext(l, 'x', 'n');
  assert.deepStrictEqual(
    [l[0].supersetId, l[1].supersetId, l[1].roundOffset],
    ['g', 'g', 2],
    'x joins g; a stays in g, keeps its offset',
  );
  l = [{ ...ex('a', 'g', [{}]), roundOffset: 1 }, ex('c', null)];
  s.normalizeGroups(l, () => 'N');
  assert.strictEqual(l[0].roundOffset, undefined, 'normalize (lone)');
  const e = { ...ex('a', 'g'), roundOffset: 3 };
  s.setGroup(e, 'g');
  assert.strictEqual(e.roundOffset, 3);
  s.setGroup(e, 'z');
  assert.strictEqual(e.roundOffset, undefined);
});

test('round 2 #1: "+ superset" on an existing exercise sets its group via setGroup before the row top-up', () => {
  const html = require('node:fs').readFileSync(path.resolve(__dirname, '../../frontend/index.html'), 'utf8');
  const i = html.indexOf('async function supersetWith(name)');
  const body = html.slice(i, html.indexOf('ssBusy = true;\n  try {\n    // A reorder', i));
  assert.match(body, /setGroup\(existing, gid\)/);
  assert.ok(body.indexOf('joinTopUps(') > 0, 'top-up via joinTopUps');
  assert.ok(
    body.indexOf('setGroup(existing, gid)') < body.indexOf('joinTopUps('),
    'offset cleared before the top-up reads it',
  );
  assert.doesNotMatch(html, /\.supersetId = (gid|g|null);/, 'no direct group writes left');
});

test('joinTopUps: "+ superset" on an exercise with 0 sets gives a whole round with both, never a half round', async () => {
  const { joinTopUps, supersetRounds } = await load('supersets.js');
  const S = (n) => Array.from({ length: n }, () => ({}));
  // anchor with no sets + the new exercise (no sets yet): one row each
  assert.deepStrictEqual(joinTopUps([ex('a', 'g'), ex('n', 'g')], 'n'), [
    { id: 'a', add: 1 },
    { id: 'n', add: 1 },
  ]);
  // anchor with 3 sets: the new one gets 3, the anchor nothing (as before)
  assert.deepStrictEqual(joinTopUps([ex('a', 'g', S(3)), ex('n', 'g')], 'n'), [{ id: 'n', add: 3 }]);
  // an existing exercise with 2 sets joins an empty anchor: the anchor gets 2 (whole rounds)
  assert.deepStrictEqual(joinTopUps([ex('a', 'g'), ex('x', 'g', S(2))], 'x'), [{ id: 'a', add: 2 }]);
  // an existing exercise with more rows than the group is left as it is; members with rows are never touched
  assert.deepStrictEqual(joinTopUps([ex('a', 'g', S(1)), ex('b', 'g', S(2)), ex('x', 'g', S(4))], 'x'), []);
  // a joiner with a roundOffset counts its offset rounds as covered
  assert.deepStrictEqual(joinTopUps([ex('a', 'g', S(3)), { ...ex('x', 'g', S(1)), roundOffset: 1 }], 'x'), [
    { id: 'x', add: 1 },
  ]);
  // after the top-up, the first round holds both exercises
  const list = [ex('a', 'g'), ex('n', 'g')];
  for (const { id, add } of joinTopUps(list, 'n')) list.find((e) => e.id === id).sets.push(...S(add));
  const r = supersetRounds(list);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].half, false);
});

test('index.html: "+ superset" (new exercise) tops up the whole joined unit, not only the new exercise', () => {
  const html = require('node:fs').readFileSync(path.resolve(__dirname, '../../frontend/index.html'), 'utf8');
  const i = html.indexOf('async function supersetWith(name)');
  const body = html.slice(i, html.indexOf('\n}\n', i));
  assert.match(body, /topUpRounds\(joinTopUps\(joined \? joined\.exercises : \[added\], id\)\)/);
  assert.doesNotMatch(
    body,
    /for \(let k = 0; k < rows; k\+\+\) if \(!\(await postSet\(id\)\)\) break;/,
    'old new-exercise-only loop gone',
  );
});
