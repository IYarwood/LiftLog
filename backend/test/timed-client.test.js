// Timed sets on the client (frontend/js/timed.js and the modules that use it):
// the TIME box (digits fill from the right), parsing/formatting, the plan
// line parser, the timer's elapsed math, stats + the PR rule, the share card,
// and the save / finish / edit rules for timed rows.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const tracking = require('../src/validation/tracking');

const load = (f) => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js', f)).href);

test('the type table matches the server (fields, default, max time)', async () => {
  const t = await load('timed.js');
  for (const k of tracking.TRACKS) assert.deepStrictEqual(t.fieldsOf(k), tracking.fieldsOf(k), k);
  assert.deepStrictEqual(t.TRACKS, tracking.TRACKS);
  assert.strictEqual(t.MAX_DURATION, tracking.MAX_DURATION);
  assert.strictEqual(t.tracksOf(null), 'reps_weight');
  assert.ok(t.isTimed('time') && t.isTimed('time_weight') && !t.isTimed('reps_weight'));
  assert.ok(t.hasWeight('time_weight') && !t.hasWeight('time') && t.hasWeight(undefined));
});

test('TIME box: digits fill from the right like a microwave', async () => {
  const { timeInputText, timeDigits } = await load('timed.js');
  assert.strictEqual(timeInputText('3'), '0:03');
  assert.strictEqual(timeInputText('0:030'), '0:30', 'typing 0 after 0:03');
  assert.strictEqual(timeInputText('130'), '1:30');
  assert.strictEqual(timeInputText('0:130'), '1:30');
  assert.strictEqual(timeInputText('1300'), '13:00');
  assert.strictEqual(timeInputText('13000'), '1:30:00');
  assert.strictEqual(timeInputText('130000'), '1:30:00', 'a sixth digit is ignored');
  assert.strictEqual(timeInputText('0:3'), '0:03', 'backspace from 0:30');
  assert.strictEqual(timeInputText(''), '');
  assert.strictEqual(timeInputText('0:00'), '', 'all zeros = blank');
  assert.strictEqual(timeInputText('90'), '0:90', 'over 59 while typing...');
  assert.strictEqual(timeDigits('1:2a3'), '123', 'only digits count');
});

test('leaving the box rolls seconds over: "90" → 1:30', async () => {
  const { normalizeTimeText } = await load('timed.js');
  assert.strictEqual(normalizeTimeText('0:90'), '1:30');
  assert.strictEqual(normalizeTimeText('90'), '1:30');
  assert.strictEqual(normalizeTimeText('1:90'), '2:30');
  assert.strictEqual(normalizeTimeText('0:30'), '0:30');
  assert.strictEqual(normalizeTimeText('9:99:99'), '10:40:39', 'too long stays visible (it shows red)');
  assert.strictEqual(normalizeTimeText(''), '');
  assert.strictEqual(normalizeTimeText('abc'), 'abc');
});

test('parseDuration: numbers are seconds, box text is m:ss / microwave digits', async () => {
  const { parseDuration } = await load('timed.js');
  assert.strictEqual(parseDuration(30), 30);
  assert.strictEqual(parseDuration(130), 130, 'a number from the server is seconds');
  assert.strictEqual(parseDuration('130'), 90, 'box digits: 1:30');
  assert.strictEqual(parseDuration('0:30'), 30);
  assert.strictEqual(parseDuration('1:02:03'), 3723);
  assert.strictEqual(parseDuration('12345'), 1 * 3600 + 23 * 60 + 45);
  assert.strictEqual(parseDuration(''), null);
  assert.strictEqual(parseDuration(null), null);
  assert.ok(Number.isNaN(parseDuration('1:3x')));
  assert.ok(Number.isNaN(parseDuration('-5')));
});

test('fmtSecs and the timed set display', async () => {
  const { fmtSecs, fmtTimedSet } = await load('timed.js');
  assert.deepStrictEqual([0, 5, 30, 65, 600, 3600, 3723].map(fmtSecs), [
    '0:00',
    '0:05',
    '0:30',
    '1:05',
    '10:00',
    '1:00:00',
    '1:02:03',
  ]);
  assert.strictEqual(fmtSecs(null), '');
  assert.strictEqual(fmtTimedSet({ duration: 30, weight: 10 }), '0:30 × 10');
  assert.strictEqual(fmtTimedSet({ duration: 30, weight: null }), '0:30');
  assert.strictEqual(fmtTimedSet({ duration: 30, weight: 0 }), '0:30');
  assert.strictEqual(fmtTimedSet({ duration: 0, weight: 10 }), '—');
  const { roundCell } = await load('supersets.js');
  assert.strictEqual(roundCell({ duration: 35, weight: 10 }), '0:35 × 10');
  assert.strictEqual(roundCell({ reps: 20, weight: 0 }), '20');
});

test('validation of a typed time (same limits as the server)', async () => {
  const { setFieldError, setErrorText, fieldSaveValue, fieldNumber } = await load('setFields.js');
  assert.strictEqual(setFieldError('duration', '0:30'), '');
  assert.strictEqual(setFieldError('duration', ''), '');
  assert.strictEqual(setFieldError('duration', 35999), '');
  assert.match(setFieldError('duration', 36000), /at most 9:59:59/);
  assert.match(setFieldError('duration', '9:99:99'), /at most/);
  assert.match(setFieldError('duration', 'x'), /like 0:30/);
  assert.match(setErrorText({ reps: '', weight: '', duration: 'x' }), /0:30/);
  assert.strictEqual(fieldSaveValue('duration', '1:30'), 90, 'sent as seconds');
  assert.strictEqual(fieldSaveValue('duration', ''), null);
  assert.strictEqual(fieldSaveValue('duration', 'x'), undefined);
  assert.strictEqual(fieldNumber('duration', '0:45'), 45);
  assert.strictEqual(fieldNumber('weight', '10,5'), 10.5);
});

test('timer: elapsed comes from the start time (true after a lock / reload); view', async () => {
  const { timerElapsed, timerView, loadTimer, saveTimer, clearTimer } = await load('timed.js');
  const t0 = 1_000_000;
  assert.strictEqual(timerElapsed(t0, t0 + 999), 0);
  assert.strictEqual(timerElapsed(t0, t0 + 41_500), 41, 'locked for 41.5 s');
  assert.strictEqual(timerElapsed(t0, t0 - 5000), 0, 'clock went back: never negative');
  assert.strictEqual(timerElapsed('nope', t0), 0);
  assert.deepStrictEqual(timerView(18, 30), { text: '0:18', pct: 60, over: false, past: '' });
  assert.deepStrictEqual(timerView(41, 30), { text: '0:41', pct: 100, over: true, past: '0:11' });
  assert.deepStrictEqual(timerView(41, null), { text: '0:41', pct: null, over: false, past: '' });
  // persisted per device; a broken / blocked storage never throws
  const mem = new Map();
  const store = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k),
  };
  saveTimer(store, { sessionId: 's', setId: 'x', startedAt: t0 });
  assert.deepStrictEqual(loadTimer(store), { sessionId: 's', setId: 'x', startedAt: t0 });
  clearTimer(store);
  assert.strictEqual(loadTimer(store), null);
  mem.set('liftlog.timer', '{bad');
  assert.strictEqual(loadTimer(store), null);
  const throwing = {
    getItem() {
      throw new Error('x');
    },
    setItem() {
      throw new Error('x');
    },
    removeItem() {
      throw new Error('x');
    },
  };
  assert.strictEqual(loadTimer(throwing), null);
  assert.doesNotThrow(() => {
    saveTimer(throwing, {});
    clearTimer(throwing);
  });
});

test('time stepper: ±5 s up to 1:00, then ±15 s, snapping onto that grid', async () => {
  const { stepDuration, targetDurationError } = await load('timed.js');
  assert.strictEqual(stepDuration('0:30', 1), 35);
  assert.strictEqual(stepDuration('0:55', 1), 60);
  assert.strictEqual(stepDuration('1:00', 1), 75);
  assert.strictEqual(stepDuration('1:15', -1), 60);
  assert.strictEqual(stepDuration('1:00', -1), 55);
  assert.strictEqual(stepDuration('0:42', 1), 45);
  assert.strictEqual(stepDuration('0:42', -1), 40);
  assert.strictEqual(stepDuration('1:02', -1), 60);
  assert.strictEqual(stepDuration('0:05', -1), 5, 'never below 0:05');
  assert.strictEqual(stepDuration('', 1), 35, 'blank starts from 0:30');
  assert.strictEqual(targetDurationError('0:30'), '');
  assert.match(targetDurationError('0:00'), /Time/);
  assert.match(targetDurationError(''), /Time/);
});

test('new exercise names: plank / hold / hang / wall sit / carry start as time', async () => {
  const { guessTracks, guessWord } = await load('timed.js');
  for (const n of [
    'Plank',
    'Side Plank',
    'Hollow Hold',
    'Dead Hang',
    'Wall Sit',
    "Farmer's Carry",
    'Suitcase Carry',
    "Farmer's Walk",
  ]) {
    assert.strictEqual(guessTracks(n), 'time', n);
  }
  for (const n of ['Hanging Leg Raise', 'Bench Press', 'Holdover Row', 'Crunch', ''])
    assert.strictEqual(guessTracks(n), 'reps_weight', n);
  assert.strictEqual(guessWord('Hollow Hold'), 'hold');
});

test('stats: longest, avg, longest at a weight or heavier; old reps sets ignored', async () => {
  const { timedStats } = await load('timed.js');
  const sets = [
    { duration: 45, weight: 10 },
    { duration: 65, weight: 0 },
    { duration: 30, weight: 25 },
    { reps: 8, weight: 135 },
  ];
  assert.deepStrictEqual(timedStats(sets, 10), { longest: 65, avg: 47, at: 45, total: 140 });
  assert.strictEqual(timedStats(sets, 20).at, 30);
  assert.strictEqual(timedStats(sets, 50).at, null);
  assert.strictEqual(timedStats(sets, null).at, null);
  assert.strictEqual(timedStats([{ reps: 8, weight: 135 }]), null);
});

test('PR rule: beats every earlier time at the same or heavier weight', async () => {
  const { timedPrIndex } = await load('timed.js');
  const prior = [
    { duration: 60, weight: 0 },
    { duration: 40, weight: 10 },
    { duration: 30, weight: 25 },
  ];
  // 45 s @ 10 beats 40 @ 10 and 30 @ 25 (not the 60 @ 0, which is lighter)
  assert.strictEqual(
    timedPrIndex(
      [
        { duration: 35, weight: 10 },
        { duration: 45, weight: 10 },
      ],
      prior,
    ),
    1,
  );
  // 50 s @ 0 does not beat 60 s @ 0
  assert.strictEqual(timedPrIndex([{ duration: 50, weight: 0 }], prior), -1);
  // heavier than anything before: any time is a PR
  assert.strictEqual(timedPrIndex([{ duration: 10, weight: 50 }], prior), 0);
  // the longest qualifying set wins, heavier on a tie
  assert.strictEqual(
    timedPrIndex(
      [
        { duration: 45, weight: 10 },
        { duration: 45, weight: 30 },
      ],
      prior,
    ),
    1,
  );
  // first time ever: nothing to beat, no PR
  assert.strictEqual(timedPrIndex([{ duration: 90, weight: 10 }], []), -1);
  assert.strictEqual(
    timedPrIndex([{ duration: 90, weight: 10 }], [{ reps: 8, weight: 10 }]),
    -1,
    'reps history is not a time',
  );
});

test('plan line parser: "Plank 3x30s @ 10", "Plank 3x0:30", "3x30" for a timed exercise', async () => {
  const { parsePlanLine, fmtTarget, fmtSupersetTarget } = await load('plans.js');
  const lib = ['Plank', 'Side Plank', 'Crunch', 'Bench Press'];
  const T = { plank: 'time_weight', 'side plank': 'time', crunch: 'reps_weight', 'bench press': 'reps_weight' };
  const tr = (n) => T[n.toLowerCase()];
  const one = (line) => parsePlanLine(line, lib, tr);
  const plank30 = { name: 'Plank', sets: 3, reps: null, duration: 30, weight: 10, tracks: 'time_weight' };
  assert.deepStrictEqual(one('Plank 3x30s @ 10'), { exercises: [plank30], superset: false });
  assert.deepStrictEqual(one('plank 3 × 0:30 @ 10 lb'), { exercises: [plank30], superset: false });
  assert.deepStrictEqual(
    one('Plank 3x30').exercises[0],
    { ...plank30, weight: null },
    'a bare number is seconds for a timed exercise',
  );
  assert.deepStrictEqual(one('Plank 3x1:00').exercises[0].duration, 60);
  assert.deepStrictEqual(one('Side Plank 3x45').exercises[0], {
    name: 'Side Plank',
    sets: 3,
    reps: null,
    duration: 45,
    weight: null,
    tracks: 'time',
  });
  assert.strictEqual(one('Side Plank 3x45 @ 10').exercises[0].tracks, 'time_weight', 'a weight needs time + lb');
  assert.deepStrictEqual(
    one('Crunch 3x30').exercises[0],
    { name: 'Crunch', sets: 3, reps: 30, weight: null },
    'reps exercise: reps',
  );
  assert.strictEqual(one('Crunch 3x30s').exercises[0].duration, 30, '"30s" is a time whatever the exercise');
  assert.deepStrictEqual(one('Bench Press 4 × 8 @ 135').exercises[0], {
    name: 'Bench Press',
    sets: 4,
    reps: 8,
    weight: 135,
  });
  assert.strictEqual(one('Wall Sit 3x45').exercises[0].duration, 45, 'a new name that will start as time');
  assert.strictEqual(one('Plank 3x0:00'), null);
  assert.strictEqual(one('Plank 3x10:00:00'), null, 'over 9:59:59');
  // supersets, both formats
  const b = one('Plank 3x1:00 @ 10 + Crunch 3x20');
  assert.deepStrictEqual(
    b.exercises.map((e) => [e.name, e.duration ?? e.reps]),
    [
      ['Plank', 60],
      ['Crunch', 20],
    ],
  );
  assert.ok(b.superset);
  const a = one('Plank + Crunch 3 x 0:30 + 20 @ 10 + 0');
  assert.deepStrictEqual(
    a.exercises.map((e) => [e.duration ?? e.reps, e.weight]),
    [
      [30, 10],
      [20, 0],
    ],
  );
  // display
  assert.strictEqual(fmtTarget({ sets: 3, duration: 30, weight: 10 }), '3 × 0:30 @ 10 lb');
  assert.strictEqual(fmtTarget({ sets: 3, duration: 45, weight: null }), '3 × 0:45');
  assert.strictEqual(
    fmtSupersetTarget([
      { sets: 3, duration: 30, weight: 10 },
      { sets: 3, reps: 20, weight: null },
    ]),
    '3 × 0:30 @ 10 + 20',
  );
});

test('save values for a timed row: time from the box or the target; weight optional', async () => {
  const { setSaveValues } = await load('plans.js');
  const tw = 'time_weight';
  assert.deepStrictEqual(setSaveValues({ duration: '0:45', weight: '10' }, null, tw), { duration: 45, weight: 10 });
  assert.deepStrictEqual(setSaveValues({ duration: '0:45', weight: '' }, null, tw), { duration: 45, weight: null });
  assert.deepStrictEqual(setSaveValues({ duration: '', weight: '', targetDuration: 30, targetWeight: 10 }, null, tw), {
    duration: 30,
    weight: 10,
  });
  assert.deepStrictEqual(
    setSaveValues({ duration: '0:40', weight: '', targetDuration: 30, targetWeight: 10 }, null, tw),
    { duration: 40, weight: 10 },
  );
  assert.deepStrictEqual(
    setSaveValues({ duration: '0:40', weight: '' }, 15, tw),
    { duration: 40, weight: 15 },
    'superset carry',
  );
  assert.strictEqual(setSaveValues({ duration: '', weight: '10' }, null, tw), null, 'weight alone is not a set');
  assert.strictEqual(setSaveValues({ duration: '0:00', weight: '' }, null, tw), null);
  assert.deepStrictEqual(setSaveValues({ duration: 50 }, null, 'time'), { duration: 50 }, 'time only: no weight sent');
  // reps rows unchanged
  assert.deepStrictEqual(setSaveValues({ reps: '8', weight: '' }), { reps: 8, weight: 0 });
});

test('finishedCopy / hasLoggedSet mirror the server for timed rows', async () => {
  const { finishedCopy, hasLoggedSet } = await load('plans.js');
  const t = { targetDuration: 30, targetWeight: 10, targetReps: null };
  const sess = {
    id: 's',
    exercises: [
      {
        id: 'p',
        name: 'Plank',
        tracks: 'time_weight',
        sets: [
          { id: 1, duration: '0:40', weight: '', savedAt: null, ...t }, // → weight from the target
          { id: 2, duration: '', weight: '15', savedAt: null, ...t }, // → time from the target
          { id: 3, duration: '', weight: '', savedAt: null, ...t }, // untouched → gone
          { id: 4, duration: '', weight: '20', savedAt: null }, // weight, no time → gone
          { id: 5, duration: 25, weight: null, savedAt: 'x' }, // saved → kept
        ],
      },
    ],
  };
  const sets = finishedCopy(sess).exercises[0].sets;
  assert.deepStrictEqual(
    sets.map((s) => [s.id, s.duration, s.weight]),
    [
      [1, 40, 10],
      [2, 30, 15],
      [5, 25, null],
    ],
  );
  assert.ok(hasLoggedSet(sess));
  assert.ok(!hasLoggedSet({ exercises: [{ tracks: 'time', sets: [{ duration: '', weight: '', savedAt: null }] }] }));
  assert.ok(hasLoggedSet({ exercises: [{ tracks: 'time', sets: [{ duration: '0:10', savedAt: null }] }] }));
});

test('supersets: a timed row with a time and no weight takes the carried weight at FINISH', async () => {
  const { carryFills } = await load('supersets.js');
  const list = [
    {
      id: 'a',
      name: 'Plank',
      tracks: 'time_weight',
      supersetId: 'g',
      sets: [
        { id: 'a1', duration: 30, weight: 10, savedAt: 'x' },
        { id: 'a2', duration: '0:35', weight: '', savedAt: null },
      ],
    },
    {
      id: 'b',
      name: 'Side Plank',
      tracks: 'time',
      supersetId: 'g',
      sets: [
        { id: 'b1', duration: 30, weight: 5, savedAt: 'x' },
        { id: 'b2', duration: '0:20', weight: '', savedAt: null },
      ],
    },
  ];
  assert.deepStrictEqual(carryFills(list), [{ exId: 'a', setId: 'a2', weight: 10 }], 'time-only logs no weight');
});

test('editing a finished workout: only the fields the exercise logs; times sent as seconds', async () => {
  const { makeDraft, draftChanges } = await load('editDraft.js');
  const orig = {
    exercises: [
      { id: 'p', tracks: 'time_weight', sets: [{ id: 1, reps: null, weight: 10, duration: 45 }] },
      { id: 'b', tracks: 'reps_weight', sets: [{ id: 2, reps: 8, weight: 135, duration: null }] },
    ],
  };
  const d = makeDraft(orig);
  d.exercises[0].sets[0].duration = '0:50';
  d.exercises[1].sets[0].reps = '9';
  assert.deepStrictEqual(draftChanges(orig, d), {
    patches: [
      { exId: 'p', setId: 1, fields: { duration: 50 } },
      { exId: 'b', setId: 2, fields: { reps: 9 } },
    ],
    invalid: [],
  });
  d.exercises[0].sets[0].duration = '';
  assert.match(draftChanges(orig, d).invalid[0].message, /Enter a value/);
  d.exercises[0].sets[0].duration = '0:45'; // back to the stored value = no change
  assert.deepStrictEqual(
    draftChanges(orig, d).patches.map((p) => p.exId),
    ['b'],
  );
});

test('share card: time is the big number, weight in the small line, "timed" total, timed PR', async () => {
  const { buildShareModel, shareCaption, layoutCard, hasShareableSets } = await load('shareCard.js');
  const session = {
    id: 'now',
    startedAt: '2026-12-07T18:00:00Z',
    finishedAt: '2026-12-07T18:53:00Z',
    exercises: [
      { name: 'Bench Press', tracks: 'reps_weight', sets: [{ reps: 8, weight: 135 }] },
      {
        name: 'Plank',
        tracks: 'time_weight',
        sets: [
          { duration: 45, weight: 10 },
          { duration: 41, weight: 10 },
          { duration: 30, weight: 15 },
          { duration: null, weight: 10 },
        ],
      },
      { name: 'Side Plank', tracks: 'time', sets: [{ duration: 45 }, { duration: 50 }] },
    ],
  };
  const history = [
    {
      id: 'old',
      startedAt: '2026-12-01T18:00:00Z',
      finishedAt: '2026-12-01T19:00:00Z',
      exercises: [{ name: 'plank', tracks: 'time_weight', sets: [{ duration: 40, weight: 10 }] }],
    },
  ];
  const m = buildShareModel(session, history, 'u', new Date('2026-12-08T00:00:00Z'));
  const plank = m.exercises[1];
  assert.ok(plank.timed);
  assert.strictEqual(plank.sets.length, 3, 'a row with no time is left out');
  assert.strictEqual(plank.best, 0);
  assert.strictEqual(plank.pr, 0, '0:45 @ 10 beats 0:40 @ 10');
  assert.strictEqual(m.exercises[2].best, 1);
  assert.strictEqual(m.exercises[2].pr, -1, 'first time: no PR');
  assert.strictEqual(m.timed, 45 + 41 + 30 + 45 + 50);
  assert.strictEqual(m.volume, 1080, 'timed sets add no volume');
  assert.strictEqual(shareCaption(m), 'Mon, Dec 7 · 6 sets · new Plank PR 0:45 @ 10 lb');
  const measure = (t, font) => String(t).length * (Number(/([\d.]+)px/.exec(font)[1]) * 0.5);
  const texts = layoutCard(m, measure)
    .items.filter((i) => i.kind === 'text')
    .map((i) => i.text);
  assert.ok(
    texts.some((t) => /3:31 timed$/.test(t)),
    'subtitle adds the timed total',
  );
  for (const t of ['0:45', '0:41', '0:30', '10 lb', '15 lb', '0:50']) assert.ok(texts.includes(t), t);
  assert.ok(!texts.includes('×0'), 'no reps line under a time');
  assert.ok(hasShareableSets({ exercises: [{ sets: [{ duration: 30 }] }] }));
});

test('review round 1: a plan row with no usable target reads "3 sets"; a timed row with only a target weight', async () => {
  const { fmtTarget, fmtSupersetTarget, setSaveValues, finishedCopy } = await load('plans.js');
  // an older reps plan row for an exercise that now tracks time (server sends reps null)
  assert.strictEqual(fmtTarget({ sets: 3, reps: null, weight: null }), '3 sets');
  assert.strictEqual(fmtTarget({ sets: 1, reps: null, weight: 10 }), '1 set @ 10 lb');
  assert.strictEqual(
    fmtSupersetTarget([
      { sets: 3, reps: null, weight: null },
      { sets: 3, reps: 20, weight: null },
    ]),
    '3 × — + 20',
  );
  // its live rows: no target time, the target weight still fills a blank weight
  const row = { duration: '0:40', weight: '', targetReps: null, targetDuration: null, targetWeight: 10 };
  assert.deepStrictEqual(setSaveValues(row, null, 'time_weight'), { duration: 40, weight: 10 });
  assert.strictEqual(
    setSaveValues({ ...row, duration: '' }, null, 'time_weight'),
    null,
    'no time typed, none planned: not a set',
  );
  // finish: such a row with a weight typed but no time is dropped (no time to fill it from)
  const s = {
    exercises: [
      {
        id: 'p',
        tracks: 'time_weight',
        sets: [{ id: 1, duration: '', weight: '25', savedAt: null, targetDuration: null, targetWeight: 10 }],
      },
    ],
  };
  assert.deepStrictEqual(finishedCopy(s).exercises, []);
});

test('review round 1: the share card PR for weight ignores timed sets of the same name', async () => {
  const { priorMaxWeight } = await load('shareCard.js');
  const session = { id: 'now', startedAt: '2026-12-08T10:00:00Z' };
  const history = [
    {
      id: 'a',
      startedAt: '2026-12-01T10:00:00Z',
      finishedAt: '2026-12-01T11:00:00Z',
      exercises: [
        {
          name: 'Plank',
          sets: [
            { duration: 60, weight: 45 },
            { reps: 10, weight: 25 },
          ],
        },
      ],
    },
  ];
  assert.strictEqual(priorMaxWeight('Plank', session, history), 25);
});
