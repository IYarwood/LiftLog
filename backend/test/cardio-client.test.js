// Cardio on the client (frontend/js): the type table and units, pace / totals
// / stats and the PR rule (best pace only over a mile / 500 m), the set
// value rules, save / finish for planned intervals, the plan line parser
// (no pace input: "mph" is not understood), plan targets, supersets with
// cardio, editing a finished interval, and the share card.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const tracking = require('../src/validation/tracking');
const { MUSCLE_GROUPS } = require('../src/validation/muscleGroup');

const load = (f) => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js', f)).href);

test('cardio type, units and limits match the server', async () => {
  const t = await load('timed.js');
  assert.deepStrictEqual(t.fieldsOf('cardio'), tracking.fieldsOf('cardio'));
  assert.deepStrictEqual(t.UNIT_KEYS, tracking.UNITS);
  assert.strictEqual(t.MAX_DISTANCE, tracking.MAX_DISTANCE);
  assert.strictEqual(t.MAX_INCLINE, tracking.MAX_INCLINE);
  assert.ok(t.isCardio('cardio') && t.isTimed('cardio') && !t.hasWeight('cardio'));
  const mg = await load('muscleGroups.js');
  assert.deepStrictEqual(mg.MUSCLE_GROUPS, MUSCLE_GROUPS);
  assert.ok(mg.MUSCLE_GROUPS.indexOf('cardio') === mg.MUSCLE_GROUPS.indexOf('misc') - 1, 'cardio sits before misc');
});

test('new names: machines and runs start as cardio; a rower in metres; lifts and holds unchanged', async () => {
  const { guessTracks, guessUnit, guessWord } = await load('timed.js');
  for (const n of [
    'Treadmill',
    'Elliptical',
    'Bike',
    'Spin Bike',
    'Rower',
    'Rowing Machine',
    'Stair Climber',
    'Stairs',
    'Outdoor Run',
    'Ski Erg',
  ]) {
    assert.strictEqual(guessTracks(n), 'cardio', n);
  }
  for (const n of ['Barbell Row', 'Upright Row', 'Bench Press', 'Cable Row'])
    assert.strictEqual(guessTracks(n), 'reps_weight', n);
  assert.strictEqual(guessTracks('Farmer Walk'), 'time');
  assert.strictEqual(guessTracks('Plank'), 'time');
  assert.deepStrictEqual(['Rower', 'Concept2 Erg', 'Treadmill', 'Bike'].map(guessUnit), ['m', 'm', 'mi', 'mi']);
  assert.strictEqual(guessWord('Treadmill'), 'treadmill');
});

test('distance, pace and incline formatting', async () => {
  const t = await load('timed.js');
  assert.strictEqual(t.fmtDistance(1.417, 'mi'), '1.42');
  assert.strictEqual(t.fmtDistance(4000, 'm'), '4,000');
  assert.strictEqual(t.fmtDistUnit(4000, 'm'), '4,000 m');
  assert.strictEqual(t.fmtDistUnit(null, 'mi'), '');
  assert.strictEqual(t.fmtPace(t.paceSecs(300, 0.25, 'mi'), 'mi'), '20:00/mi');
  assert.strictEqual(t.fmtPace(t.paceSecs(1200, 4000, 'm'), 'm'), '2:30/500m', 'rower: pace per 500 m');
  assert.strictEqual(t.fmtPace(t.paceSecs(1800, 5, 'km'), 'km', true), '6:00');
  assert.strictEqual(t.paceSecs(300, null, 'mi'), null, 'no distance, no pace');
  assert.strictEqual(t.paceSecs('5:00', '0.5', 'mi'), 600, 'typed text works');
  assert.strictEqual(t.fmtIncline(8), '8%');
  assert.strictEqual(t.fmtIncline(null), '');
  assert.strictEqual(t.fmtCardioSet({ duration: 1200, distance: 1.17, incline: 8 }, 'mi'), '20:00 · 1.17 mi · 8%');
  assert.strictEqual(t.fmtCardioSet({ duration: 2100 }, 'mi'), '35:00', 'time-only elliptical');
  assert.ok(Math.abs(t.toMiles(4000, 'm') - 2.4855) < 0.001);
});

test('totals: time of every interval; average pace over the intervals with a distance', async () => {
  const { cardioTotals, fmtPace } = await load('timed.js');
  const t = cardioTotals(
    [
      { duration: 300, distance: 0.25, incline: 0 },
      { duration: 1200, distance: 1.17, incline: 8 },
      { duration: 0, distance: 9 },
    ],
    'mi',
  );
  assert.deepStrictEqual([t.time, t.distance, fmtPace(t.pace, 'mi'), t.incline], [1500, 1.42, '17:36/mi', 8]);
  const mixed = cardioTotals([{ duration: 600 }, { duration: 600, distance: 1 }], 'mi');
  assert.deepStrictEqual(
    [mixed.time, mixed.distance, mixed.pace],
    [1200, 1, 600],
    'a time-only warm-up does not slow the pace',
  );
  assert.strictEqual(cardioTotals([{ duration: 1800 }], 'mi').pace, null);
  assert.strictEqual(cardioTotals([], 'mi'), null);
});

test('best pace only counts intervals of at least a mile (500 m on the rower)', async () => {
  const { cardioStats } = await load('timed.js');
  const st = cardioStats([{ duration: 120, distance: 0.5 }, { duration: 2700, distance: 3.1 }, { duration: 30 }], 'mi');
  assert.deepStrictEqual(
    [st.longest, st.farthest, Math.round(st.bestPace)],
    [2700, 3.1, 871],
    'the 4:00/mi half mile does not count',
  );
  assert.strictEqual(cardioStats([{ duration: 120, distance: 0.5 }], 'mi').bestPace, null);
  assert.strictEqual(
    Math.round(
      cardioStats(
        [
          { duration: 100, distance: 499 },
          { duration: 120, distance: 500 },
        ],
        'm',
      ).bestPace,
    ),
    120,
  );
  assert.strictEqual(cardioStats([{ duration: 600, distance: 1.6 }], 'km').bestPace, null, 'km: a mile is 1.609 km');
});

test('PRs: longest / farthest / pace against earlier intervals; a first time is not a PR', async () => {
  const { cardioPrs } = await load('timed.js');
  const prior = [
    { duration: 1200, distance: 4000 },
    { duration: 1500, distance: 5000 },
  ];
  assert.deepStrictEqual(
    cardioPrs(
      [
        { duration: 1200, distance: 4000 },
        { duration: 120, distance: 500 },
      ],
      prior,
      'm',
    ),
    { longest: -1, farthest: -1, pace: 1 },
    '2:00/500m beats 2:30',
  );
  assert.deepStrictEqual(cardioPrs([{ duration: 1800, distance: 5200 }], prior, 'm'), {
    longest: 0,
    farthest: 0,
    pace: -1,
  });
  assert.deepStrictEqual(
    cardioPrs([{ duration: 100, distance: 400 }], prior, 'm'),
    { longest: -1, farthest: -1, pace: -1 },
    'under 500 m: no pace PR',
  );
  assert.deepStrictEqual(cardioPrs([{ duration: 1200, distance: 4000 }], [], 'm'), {
    longest: -1,
    farthest: -1,
    pace: -1,
  });
});

test('set values: distance and incline limits; blank is fine', async () => {
  const f = await load('setFields.js');
  assert.strictEqual(f.setFieldError('distance', ''), '');
  assert.strictEqual(f.setFieldError('distance', '1,5'), '', 'decimal comma');
  assert.strictEqual(f.setFieldError('distance', '4000'), '');
  assert.match(f.setFieldError('distance', '100000'), /at most/);
  assert.match(f.setFieldError('distance', 'abc'), /Distance/);
  assert.strictEqual(f.setFieldError('incline', '12.5'), '');
  assert.match(f.setFieldError('incline', '41'), /Incline/);
  assert.match(f.setErrorText({ duration: '5:00', distance: 'x', incline: '99' }), /Distance.*Incline/);
  assert.strictEqual(f.fieldSaveValue('distance', '1,25'), '1.25');
  assert.strictEqual(f.fieldSaveValue('incline', ''), null);
});

test('save: time required; blanks take the planned targets; a typed distance is the one used', async () => {
  const { setSaveValues, finishedCopy, hasLoggedSet } = await load('plans.js');
  assert.strictEqual(setSaveValues({ duration: '', distance: '1' }, null, 'cardio'), null, 'no time, nothing to save');
  assert.deepStrictEqual(setSaveValues({ duration: '35:00', distance: '', incline: '' }, null, 'cardio'), {
    duration: 2100,
    distance: null,
    incline: null,
  });
  const planned = {
    duration: '',
    distance: '1.3',
    incline: '',
    targetDuration: 1200,
    targetDistance: 1.17,
    targetIncline: 8,
  };
  assert.deepStrictEqual(setSaveValues(planned, null, 'cardio'), { duration: 1200, distance: 1.3, incline: 8 });
  // finish: an untouched planned interval is dropped; one with anything typed takes its targets
  const sess = {
    exercises: [
      {
        id: 'e',
        tracks: 'cardio',
        unit: 'mi',
        sets: [
          {
            id: 'a',
            duration: '',
            distance: '',
            incline: '',
            targetDuration: 300,
            targetDistance: 0.25,
            targetIncline: 0,
          },
          {
            id: 'b',
            duration: '',
            distance: '1.3',
            incline: '',
            targetDuration: 1200,
            targetDistance: 1.17,
            targetIncline: 8,
          },
          { id: 'c', duration: '', distance: '2', incline: '' },
        ],
      },
    ],
  };
  const done = finishedCopy(sess).exercises[0].sets;
  assert.deepStrictEqual(
    done.map((s) => [s.id, s.duration, s.distance, s.incline]),
    [['b', 1200, 1.3, 8]],
  );
  assert.ok(hasLoggedSet(sess));
});

test('plan lines: time first, then distance / incline in any order; "then" intervals; no pace or speed', async () => {
  const { parsePlanLine, fmtTarget, planLines } = await load('plans.js');
  const lib = ['Treadmill', 'Rower', 'Plank', 'Squat'];
  const tf = (n) =>
    ({ treadmill: 'cardio', rower: 'cardio', plank: 'time_weight', squat: 'reps_weight' })[n.toLowerCase()];
  const uf = (n) => ({ treadmill: 'mi', rower: 'm' })[n.toLowerCase()];
  const p = (l) => parsePlanLine(l, lib, tf, uf);
  let r = p('Treadmill 30:00 @ 12%, 2 mi');
  assert.deepStrictEqual(r.exercises[0].intervals, [{ duration: 1800, distance: 2, incline: 12 }]);
  assert.strictEqual(fmtTarget(r.exercises[0]), '30:00 · 2 mi · 12%');
  assert.deepStrictEqual(p('Rower 20:00, 4000m').exercises[0].intervals, [
    { duration: 1200, distance: 4000, incline: null },
  ]);
  assert.deepStrictEqual(p('treadmill 45 min').exercises[0], {
    name: 'Treadmill',
    sets: 1,
    reps: null,
    duration: 2700,
    weight: null,
    tracks: 'cardio',
    unit: 'mi',
    intervals: [{ duration: 2700, distance: null, incline: null }],
  });
  r = p('Treadmill 5:00 then 20:00 @ 8% then 5:00');
  assert.deepStrictEqual(
    r.exercises[0].intervals.map((i) => [i.duration, i.incline]),
    [
      [300, null],
      [1200, 8],
      [300, 8],
    ],
    'incline carries over',
  );
  assert.strictEqual(
    p('Treadmill 30:00 5 km').exercises[0].intervals[0].distance,
    3.11,
    'converted to the exercise unit',
  );
  assert.strictEqual(p('Treadmill 30:00 @ 3.5 mph'), null, 'there is no pace / speed input');
  assert.strictEqual(p('Treadmill 30:00 @ 50%'), null, 'incline over 40');
  // supersets: cardio + cardio (run / row back and forth), cardio + lift
  r = p('Treadmill 5:00, 0.5 mi + Rower 5:00, 1000m');
  assert.ok(r.superset);
  assert.deepStrictEqual(
    r.exercises.map((e) => [e.name, e.sets, e.unit]),
    [
      ['Treadmill', 1, 'mi'],
      ['Rower', 1, 'm'],
    ],
  );
  r = p('Treadmill 3x5:00 + Rower 3x4:00');
  assert.deepStrictEqual(
    r.exercises.map((e) => e.intervals.length),
    [3, 3],
  );
  r = p('Treadmill 10:00 + Plank 3x0:30');
  assert.deepStrictEqual(
    r.exercises.map((e) => e.sets),
    [3, 3],
    'one rounds count',
  );
  assert.strictEqual(r.exercises[0].intervals.length, 3, 'the cardio part repeats');
  // lines without cardio are left to the other parsers, unchanged
  assert.deepStrictEqual(p('Squat 5x5').exercises[0], { name: 'Squat', sets: 5, reps: 5, weight: null });
  assert.strictEqual(p('Plank 3x0:30 @ 10').exercises[0].duration, 30);
  // plan card lines
  assert.deepStrictEqual(
    planLines([
      {
        name: 'Treadmill',
        sets: 2,
        intervals: [
          { duration: 300, distance: 0.25, incline: 0 },
          { duration: 1200, incline: 8 },
        ],
        unit: 'mi',
      },
      { name: 'Rower', sets: 1, intervals: [{ duration: 1200, distance: 4000 }], unit: 'm' },
    ]).map((l) => l.target),
    ['5:00 · 0.25 mi → 20:00 · 8%', '20:00 · 4,000 m'],
    '0% is left out',
  );
  assert.strictEqual(
    fmtTarget({ sets: 3, intervals: Array(3).fill({ duration: 300, distance: 0.5 }), unit: 'mi' }),
    '3 × 5:00 · 0.5 mi',
  );
});

test('supersets with cardio: round cells, no weight carried', async () => {
  const { roundCell, carryFills } = await load('supersets.js');
  assert.strictEqual(
    roundCell({ duration: 300, distance: 0.5, incline: 1 }, { tracks: 'cardio', unit: 'mi' }),
    '5:00 · 0.5 mi · 1%',
  );
  assert.strictEqual(roundCell({ duration: 240, distance: 1000 }, { tracks: 'cardio', unit: 'm' }), '4:00 · 1,000 m');
  const list = [
    {
      id: 'r',
      tracks: 'cardio',
      unit: 'mi',
      supersetId: 'g',
      sets: [
        { id: 'a', duration: 300, weight: 10, savedAt: 'x' },
        { id: 'b', duration: '5:00' },
      ],
    },
    {
      id: 'w',
      tracks: 'cardio',
      unit: 'm',
      supersetId: 'g',
      sets: [
        { id: 'c', duration: 240, savedAt: 'x' },
        { id: 'd', duration: '4:00' },
      ],
    },
  ];
  assert.deepStrictEqual(carryFills(list), [], 'cardio logs no weight');
});

test('editing a finished interval: distance / incline may be blanked (cleared), time may not', async () => {
  const { draftChanges } = await load('editDraft.js');
  const orig = {
    exercises: [{ id: 'e', tracks: 'cardio', sets: [{ id: 's', duration: 1200, distance: 4000, incline: 2 }] }],
  };
  const d = (s) => ({ exercises: [{ id: 'e', tracks: 'cardio', sets: [{ id: 's', ...s }] }] });
  assert.deepStrictEqual(draftChanges(orig, d({ duration: '20:00', distance: '', incline: '3' })).patches, [
    { exId: 'e', setId: 's', fields: { distance: null, incline: 3 } },
  ]);
  assert.strictEqual(draftChanges(orig, d({ duration: '', distance: '4000', incline: '2' })).invalid.length, 1);
});

test('share card: cardio rows get time / distance / pace / incline; cardio totals in the subtitle', async () => {
  const { buildShareModel, layoutCard, shareCaption, hasShareableSets } = await load('shareCard.js');
  const earlier = {
    id: 'old',
    startedAt: '2026-12-02T12:00:00Z',
    finishedAt: '2026-12-02T13:00:00Z',
    exercises: [{ name: 'Rower', tracks: 'cardio', unit: 'm', sets: [{ duration: 1500, distance: 5000 }] }],
  };
  const s = {
    id: 'new',
    startedAt: '2026-12-09T23:12:00Z',
    finishedAt: '2026-12-10T00:05:00Z',
    exercises: [
      {
        name: 'Treadmill',
        tracks: 'cardio',
        unit: 'mi',
        supersetId: 'g',
        sets: [
          { duration: 300, distance: 0.25, incline: 0 },
          { duration: 1200, distance: 1.17, incline: 8 },
        ],
      },
      {
        name: 'Rower',
        tracks: 'cardio',
        unit: 'm',
        supersetId: 'g',
        sets: [
          { duration: 1200, distance: 4000 },
          { duration: 120, distance: 500 },
        ],
      },
      { name: 'Plank', tracks: 'time_weight', sets: [{ duration: 45, weight: 10 }] },
      { name: 'Elliptical', tracks: 'cardio', unit: 'mi', sets: [{ duration: 600, distance: null, incline: null }] },
    ],
  };
  assert.ok(hasShareableSets(s));
  const m = buildShareModel(s, [earlier, s], 'me', new Date('2026-12-11T12:00:00Z'));
  const tr = m.exercises[0],
    row = m.exercises[1];
  assert.ok(tr.cardio && tr.group === 1 && row.group === 1, 'cardio + cardio superset keeps its rail');
  assert.deepStrictEqual([tr.totals.time, tr.totals.distance, tr.totals.incline], [1500, 1.42, 8]);
  assert.deepStrictEqual(row.prs, { longest: -1, farthest: -1, pace: 1 });
  assert.strictEqual(tr.pr, -1, 'first treadmill: nothing to beat');
  assert.strictEqual(m.cardio, 1500 + 1320 + 600);
  assert.strictEqual(m.cardioMiles, Math.round((1.42 + 4500 / 1609.344) * 10) / 10);
  assert.strictEqual(m.timed, 45, 'cardio is not counted as "timed"');
  assert.strictEqual(m.volume, 0);
  assert.match(shareCaption(m), /new Rower PR 2:00\/500m/);
  const measure = (t, font) => String(t).length * (parseFloat(/([\d.]+)px/.exec(font)[1]) * 0.55);
  const lay = layoutCard(m, measure);
  const texts = lay.items.filter((i) => i.kind === 'text').map((i) => i.text);
  assert.ok(
    texts.includes('25:00') && texts.includes('1.42') && texts.includes('17:36') && texts.includes('8%'),
    'treadmill cells',
  );
  assert.ok(texts.includes('/500 m') && texts.includes('4,500'), 'rower cells');
  assert.ok(
    texts.some((t) => /57:00 cardio, 4\.2 mi/.test(t)),
    'subtitle',
  );
  const amber = lay.items.filter((i) => i.kind === 'text' && i.color === '#f0a030').map((i) => i.text);
  assert.ok(amber.includes('2:00 · 500'), 'the record interval is amber in the intervals line');
  assert.ok(!amber.includes('2:27'), 'the average pace is not the record');
  // a one-interval elliptical with no distance: just a time cell
  const ell = m.exercises[3];
  assert.deepStrictEqual([ell.totals.time, ell.totals.distance, ell.totals.pace], [600, null, null]);
  assert.ok(lay.height > 0 && lay.items.every((i) => i.kind !== 'text' || Number.isFinite(i.x)));
});

test('round 1: names with a trailing digit or suffix still guess cardio; unrelated words do not', async () => {
  const { guessTracks, guessUnit } = await load('timed.js');
  for (const n of ['Treadmill2', 'Treadmill 2', 'Rower-B', 'Bike3', 'Elliptical (gym)'])
    assert.strictEqual(guessTracks(n), 'cardio', n);
  for (const n of ['Ergonomic Curl', 'Spinal Twist', 'Runway Lunge', 'Bikers Row', 'Rowingham Press'])
    assert.strictEqual(guessTracks(n), 'reps_weight', n);
  assert.strictEqual(guessUnit('Rower2'), 'm');
});

test('round 1: metres are whole numbers; an edit cleared time says "Enter a time"', async () => {
  const f = await load('setFields.js');
  assert.strictEqual(f.setFieldError('distance', '4000.5', 'm'), 'Meters: a whole number like 4000.');
  assert.strictEqual(f.setFieldError('distance', '4000', 'm'), '');
  assert.strictEqual(f.setFieldError('distance', '1.5', 'mi'), '');
  assert.strictEqual(f.fieldSaveValue('distance', '12.5', 'm'), undefined, 'not sent');
  const { draftChanges } = await load('editDraft.js');
  const orig = {
    exercises: [{ id: 'e', tracks: 'cardio', unit: 'm', sets: [{ id: 's', duration: 1200, distance: 4000 }] }],
  };
  const bad = draftChanges(orig, {
    exercises: [{ id: 'e', tracks: 'cardio', unit: 'm', sets: [{ id: 's', duration: '', distance: '4000' }] }],
  });
  assert.match(bad.invalid[0].message, /Enter a time or delete the interval/);
});

test('round 1: share intervals line never shrinks below 22px: drops a constant incline, then "+N more" keeping the record', async () => {
  const { intervalLine } = await load('shareCard.js');
  const measure = (t, font) => String(t).length * (parseFloat(/([\d.]+)px/.exec(font)[1]) * 0.6);
  const px = (font) => parseFloat(/([\d.]+)px/.exec(font)[1]);
  const ex = (n, inc) => ({
    unit: 'mi',
    sets: Array.from({ length: n }, (_, k) => ({ duration: 300, distance: 0.5 + k / 100, incline: inc(k) })),
  });
  // short: everything, incline kept
  let l = intervalLine(
    ex(2, () => 2),
    new Set(),
    562,
    measure,
  );
  assert.ok(
    px(l.font) >= 22 &&
      l.segs
        .map((s) => s[0])
        .join('')
        .includes('2%'),
  );
  // a constant incline is dropped before anything else
  l = intervalLine(
    ex(3, () => 1),
    new Set(),
    562,
    measure,
  );
  assert.ok(px(l.font) >= 22);
  assert.ok(
    !l.segs
      .map((s) => s[0])
      .join('')
      .includes('%'),
  );
  // 8 varied intervals: 22px, some shown, the skipped count where the gap is, the record (index 6) kept and amber
  l = intervalLine(
    ex(8, (k) => k),
    new Set([6]),
    562,
    measure,
  );
  const txt = l.segs.map((s) => s[0]).join('');
  assert.strictEqual(px(l.font), 22);
  assert.match(txt, / → \+\d+ → 5:00 · 0\.56/, 'the gap before the record says how many are skipped');
  assert.match(txt, / → \+1$/, 'the one after the record too');
  assert.ok(
    l.segs.some(([t, rec]) => rec && t.startsWith('5:00 · 0.56')),
    'record interval kept',
  );
  assert.ok(measure(txt, l.font) <= 562);
});
