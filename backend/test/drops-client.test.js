// Drop sets (Update 05), the client side: frontend/js/drops.js helpers, the
// typed plan line ("Bench 3x8 @ 160 drop 4 @ 135"), plan lines, the local
// finished copy, the edit draft, and the share card (volume includes drops,
// set count / best / PR never do; the row grows only with drops).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const mod = (f) => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js', f)).href);
const html = fs.readFileSync(path.resolve(__dirname, '../../frontend/index.html'), 'utf8');

test('suggestDrop: ~15% lighter to the nearest 5 lb, always lighter; nextDropWeight chains', async () => {
  const { suggestDrop, nextDropWeight, canDrop, MAX_DROPS } = await mod('drops.js');
  assert.deepStrictEqual([160, 135, 100, 45, 20, 10].map(suggestDrop), [135, 115, 85, 40, 15, 5]);
  assert.strictEqual(suggestDrop(5), null);
  assert.strictEqual(suggestDrop(0), null);
  assert.strictEqual(suggestDrop(''), null);
  assert.strictEqual(nextDropWeight({ weight: 160 }), 135);
  assert.strictEqual(nextDropWeight({ weight: 160, drops: [{ weight: 135 }] }), 115);
  assert.strictEqual(
    nextDropWeight({ weight: 160, drops: [{ weight: '', targetWeight: 135 }] }),
    115,
    'a placeholder counts',
  );
  assert.strictEqual(nextDropWeight({ weight: '', targetWeight: 160 }), 135, "a planned set's target");
  assert.strictEqual(MAX_DROPS, 3);
  assert.ok(canDrop('reps_weight') && canDrop('time_weight') && canDrop(undefined));
  assert.ok(!canDrop('time') && !canDrop('cardio'));
});

test('dropSaveValues: blanks take the targets; reps (or a time) required', async () => {
  const { dropSaveValues } = await mod('drops.js');
  assert.deepStrictEqual(dropSaveValues({ reps: '4', weight: '', targetWeight: 135 }), { reps: 4, weight: 135 });
  assert.deepStrictEqual(dropSaveValues({ reps: '', weight: '', targetReps: 4, targetWeight: 115 }), {
    reps: 4,
    weight: 115,
  });
  assert.deepStrictEqual(dropSaveValues({ reps: '6', weight: '' }), { reps: 6, weight: 0 }, 'bodyweight drop');
  assert.strictEqual(dropSaveValues({ reps: '', weight: '135' }), null, '0 × 135 is not a drop');
  assert.deepStrictEqual(dropSaveValues({ duration: '0:30', weight: '', targetWeight: 50 }, 'time_weight'), {
    duration: 30,
    weight: 50,
  });
  assert.strictEqual(dropSaveValues({ duration: '', weight: '50' }, 'time_weight'), null);
});

test('fmtDrop / dropHeavier / dropCount', async () => {
  const { fmtDrop, dropHeavier, dropCount } = await mod('drops.js');
  assert.strictEqual(fmtDrop({ reps: 4, weight: 135 }), '4 × 135');
  assert.strictEqual(fmtDrop({ reps: 6, weight: 0 }), '6');
  assert.strictEqual(fmtDrop({ duration: 30, weight: 50 }, 'time_weight'), '0:30 × 50');
  assert.ok(dropHeavier({ weight: '170' }, { weight: 160 }));
  assert.ok(!dropHeavier({ weight: '135' }, { weight: 160 }));
  assert.ok(!dropHeavier({ weight: '' }, { weight: 160 }));
  const ex = {
    tracks: 'reps_weight',
    sets: [
      {
        reps: 8,
        weight: 160,
        drops: [
          { reps: 4, weight: 135 },
          { reps: 4, weight: 115 },
        ],
      },
      { reps: 8, weight: 160, drops: [{ reps: null, weight: 95 }] }, // never logged
    ],
  };
  assert.strictEqual(dropCount(ex), 2);
});

test('typed plan lines: drop words, repeats, bare drop, every set, "+ drop", supersets, limits', async () => {
  const { parsePlanLine, planLines, parsedDropsText } = await mod('plans.js');
  const tracks = (n) =>
    /plank/i.test(n) ? 'time' : /treadmill/i.test(n) ? 'cardio' : /carry/i.test(n) ? 'time_weight' : undefined;
  const p = (t, lib = []) => parsePlanLine(t, lib, tracks);
  assert.deepStrictEqual(p('Bench 3x8 @ 160 drop 4 @ 135').exercises[0], {
    name: 'Bench',
    sets: 3,
    reps: 8,
    weight: 160,
    drops: [{ reps: 4, weight: 135 }],
    dropsOn: 'last',
  });
  assert.deepStrictEqual(p('Bench 3x8 @ 160 drop 4 @ 135 drop 4 @ 115').exercises[0].drops, [
    { reps: 4, weight: 135 },
    { reps: 4, weight: 115 },
  ]);
  assert.deepStrictEqual(
    p('Bench 3x8 @ 160 drop').exercises[0].drops,
    [{ reps: null, weight: 135 }],
    'bare: ~15% lighter, reps blank',
  );
  assert.strictEqual(p('Bench 3x8 @ 160 drop 4 @ 135 every set').exercises[0].dropsOn, 'every');
  assert.deepStrictEqual(p('Bench 3x8 @ 160 + drop 4 @ 135').exercises[0].drops, [{ reps: 4, weight: 135 }]);
  assert.strictEqual(
    p('Bench 3x8 @ 160 + drop', ['Drop']),
    null,
    'a library "Drop": + means superset, and that line is not one',
  );
  const ss = p('Incline 2x10 @ 60 drop 6 @ 45 + Fly 2x12 @ 40');
  assert.ok(ss.superset);
  assert.deepStrictEqual(ss.exercises[0].drops, [{ reps: 6, weight: 45 }]);
  assert.ok(!('drops' in ss.exercises[1]));
  assert.deepStrictEqual(p('Farmer Carry 2x0:40 @ 70 drop 0:30 @ 50').exercises[0].drops, [
    { duration: 30, weight: 50 },
  ]);
  assert.strictEqual(p('Plank 3x0:30 drop'), null, 'no drops on time-only');
  assert.strictEqual(p('Treadmill 20:00 drop'), null, 'no drops on cardio');
  assert.strictEqual(p('Bench 3x8 @ 160 drop 4 drop 4 drop 4 drop 4'), null, 'max 3');
  assert.strictEqual(p('Bench 3x8 @ 160 drop 0 @ 135'), null, 'reps 1–100');
  assert.deepStrictEqual(
    p('Drop Push-Up 3x10').exercises[0],
    { name: 'Drop Push-Up', sets: 3, reps: 10, weight: null },
    'a name with the word',
  );
  // "@ 25 + bw" (a superset's weights) is never split as a "+ name".
  const bw = p('Dips + Push-Up 3x10 @ 25 + bw drop 6');
  assert.deepStrictEqual(
    bw.exercises.map((e) => [e.name, e.weight, e.drops || null]),
    [
      ['Dips', 25, null],
      ['Push-Up', null, [{ reps: 6, weight: null }]],
    ],
  );
  // ...but a superset part NAMED "BW Squat" is still its own part.
  const bws = p('Lunge 3x10 @ 25 drop 6 + BW Squat 3x15');
  assert.deepStrictEqual(
    bws.exercises.map((e) => [e.name, e.drops || null]),
    [
      ['Lunge', [{ reps: 6, weight: 20 }]],
      ['BW Squat', null],
    ],
  );
  assert.deepStrictEqual(
    p('Squat 5x5 @ 225'),
    { exercises: [{ name: 'Squat', sets: 5, reps: 5, weight: 225 }], superset: false },
    'no drops: unchanged',
  );
  // Lines + the add button's echo.
  const bench = p('Bench 3x8 @ 160 drop 4 @ 135 drop 4 @ 115').exercises[0];
  assert.deepStrictEqual(planLines([bench])[0], {
    name: 'Bench',
    target: '3 × 8 @ 160 lb',
    superset: false,
    drops: '↓ 4 @ 135 ↓ 4 @ 115',
  });
  assert.strictEqual(parsedDropsText([bench]), ' ↓ 4 @ 135 ↓ 4 @ 115 on the last set');
  assert.strictEqual(planLines([{ ...bench, dropsOn: 'every' }])[0].dropsWhere, 'on every set');
  assert.match(planLines(ss.exercises.map((e) => ({ ...e, superset: 1 })))[0].target, /10 @ 60 ↓ 6 @ 45 \+ 12 @ 40/);
});

test('typed lines: a short reason when drops are the problem', async () => {
  const { dropLineProblem } = await mod('plans.js');
  const tracks = (n) => (/plank/i.test(n) ? 'time' : /treadmill/i.test(n) ? 'cardio' : undefined);
  assert.strictEqual(
    dropLineProblem('Side Plank 3x0:30 drop', [], tracks),
    'drops need a weight (reps + lb or time + lb)',
  );
  assert.strictEqual(dropLineProblem('Bench 3x8 @ 160 drop 4 drop 4 drop 4 drop 4', [], tracks), 'max 3 drops per set');
  assert.strictEqual(dropLineProblem('Bench 3x8 @ 160 drop 4 @ 135', [], tracks), '');
  assert.strictEqual(dropLineProblem('Squat 5x5', [], tracks), '');
});

test('finishedCopy: an untouched planned set with a typed drop is done as planned (server step 1e)', async () => {
  const { finishedCopy } = await mod('plans.js');
  const sess = {
    exercises: [
      {
        id: 'e',
        tracks: 'reps_weight',
        sets: [
          {
            id: 's1',
            reps: '',
            weight: '',
            savedAt: null,
            targetReps: 8,
            targetWeight: 160,
            drops: [{ id: 'd1', reps: '4', weight: '', targetWeight: 135 }],
          },
          {
            id: 's2',
            reps: '',
            weight: '',
            savedAt: null,
            targetReps: 8,
            targetWeight: 160,
            drops: [{ id: 'd2', reps: '', weight: '', targetReps: 4, targetWeight: 135 }],
          },
        ],
      },
    ],
  };
  const out = finishedCopy(sess).exercises[0].sets;
  assert.deepStrictEqual(
    out.map((s) => [s.id, s.reps, s.weight, s.drops.map((d) => [d.reps, d.weight])]),
    [['s1', 8, 160, [['4', 135]]]],
  );
});

test('finishedCopy: drops follow their set; typed drops take the target weight; empty ones go', async () => {
  const { finishedCopy } = await mod('plans.js');
  const sess = {
    exercises: [
      {
        id: 'e',
        tracks: 'reps_weight',
        sets: [
          {
            id: 's1',
            reps: 8,
            weight: 160,
            savedAt: 't',
            drops: [
              { id: 'd1', reps: 4, weight: 135, savedAt: 't' },
              { id: 'd2', reps: '4', weight: '', savedAt: null, targetWeight: 115 },
              { id: 'd3', reps: '', weight: '95', savedAt: null, targetWeight: 95 },
            ],
          },
          {
            id: 's2',
            reps: '',
            weight: '',
            savedAt: null,
            targetReps: 8,
            targetWeight: 160,
            drops: [{ id: 'd4', reps: '4', weight: '' }],
          },
        ],
      },
    ],
  };
  const out = finishedCopy(sess).exercises[0].sets;
  assert.deepStrictEqual(
    out.map((s) => s.id),
    ['s1', 's2'],
    's2 is kept: its drop has reps typed (done as planned)',
  );
  assert.deepStrictEqual(
    out[0].drops.map((d) => [d.id, d.reps, d.weight]),
    [
      ['d1', 4, 135],
      ['d2', '4', 115],
    ],
  );
  assert.deepStrictEqual([out[1].reps, out[1].weight], [8, 160]);
});

test('edit draft: drops copied, changes patched, a drop without reps is removed (never blocks done)', async () => {
  const { makeDraft, draftChanges } = await mod('editDraft.js');
  const orig = {
    exercises: [
      {
        id: 'e',
        tracks: 'reps_weight',
        sets: [
          {
            id: 's1',
            reps: 8,
            weight: 160,
            drops: [
              { id: 'd1', reps: 4, weight: 135 },
              { id: 'd2', reps: null, weight: null },
            ],
          },
        ],
      },
    ],
  };
  const d = makeDraft(orig);
  assert.notStrictEqual(d.exercises[0].sets[0].drops[0], orig.exercises[0].sets[0].drops[0], 'deep copy');
  d.exercises[0].sets[0].drops[0].weight = '125';
  d.exercises[0].sets[0].drops[1].weight = '115';
  let r = draftChanges(orig, d);
  assert.deepStrictEqual(r.patches, [{ exId: 'e', setId: 'd1', fields: { weight: 125 } }]);
  assert.deepStrictEqual(r.invalid, [], 'an empty drop never blocks "done"');
  assert.deepStrictEqual(r.removes, [{ exId: 'e', setId: 'd2' }], '...it is deleted instead');
  // An orphan already on the server (both blank) is removed too, and isn't "a change" to discard.
  const { hasDraftChanges } = await mod('editDraft.js');
  assert.strictEqual(hasDraftChanges(orig, makeDraft(orig)), false);
  assert.deepStrictEqual(draftChanges(orig, makeDraft(orig)).removes, [{ exId: 'e', setId: 'd2' }]);
  d.exercises[0].sets[0].drops[1].reps = '4';
  r = draftChanges(orig, d);
  assert.deepStrictEqual(
    r.patches.map((x) => [x.setId, x.fields]),
    [
      ['d1', { weight: 125 }],
      ['d2', { reps: 4, weight: 115 }],
    ],
  );
  assert.deepStrictEqual(r.invalid, []);
  assert.ok(!('removes' in r));
  // A LOGGED drop cleared or zeroed is never deleted silently: fix it or delete it.
  for (const v of ['', '0']) {
    const c = makeDraft(orig);
    c.exercises[0].sets[0].drops[0].reps = v;
    const rc = draftChanges(orig, c);
    assert.ok(!(rc.removes || []).some((x) => x.setId === 'd1'), `logged drop reps "${v}" is not removed`);
    assert.deepStrictEqual(
      rc.invalid.map((x) => [x.setId, x.message]),
      [['d1', "Enter the drop's reps or delete it."]],
      `reps "${v}"`,
    );
    assert.deepStrictEqual(rc.patches, []);
  }
  d.exercises[0].sets[0].drops[1].reps = '99999';
  assert.strictEqual(draftChanges(orig, d).invalid[0].setId, 'd2', 'a bad value is still invalid, not removed');
});

const measure = (t, font, spacing = 0) => {
  const px = Number(/([\d.]+)px/.exec(font)[1]);
  return [...String(t)].length * px * (/Mono/.test(font) ? 0.6 : 0.45) + spacing * [...String(t)].length;
};
const inBounds = (layout) =>
  layout.items
    .filter((i) => i.kind === 'text')
    .every((i) => i.left >= 66 - 0.5 && i.left + i.w <= layout.width - 66 + 0.5 && i.y > 0 && i.y <= layout.height);

test('share card: volume includes drops, set count / best / PR never do; drops stack under their set', async () => {
  const { buildShareModel, layoutCard } = await mod('shareCard.js');
  const NOW = new Date('2026-12-12T23:00:00');
  const mk = (drops) => ({
    id: 'w',
    startedAt: '2026-12-12T21:51:00',
    finishedAt: '2026-12-12T22:48:00',
    exercises: [
      {
        id: 'b',
        name: 'Bench Press',
        tracks: 'reps_weight',
        sets: [
          { reps: 8, weight: 190 },
          { reps: 8, weight: 185 },
          {
            reps: 8,
            weight: 160,
            ...(drops
              ? {
                  drops: [
                    { reps: 4, weight: 135 },
                    { reps: 4, weight: 115 },
                    { reps: null, weight: 300 },
                  ],
                }
              : {}),
          },
        ],
      },
      {
        id: 'i',
        name: 'Incline DB Press',
        supersetId: 'g',
        tracks: 'reps_weight',
        sets: [
          { reps: 10, weight: 60 },
          { reps: 10, weight: 60, ...(drops ? { drops: [{ reps: 6, weight: 45 }] } : {}) },
        ],
      },
      {
        id: 'f',
        name: 'Cable Fly',
        supersetId: 'g',
        tracks: 'reps_weight',
        sets: [
          { reps: 12, weight: 40 },
          { reps: 12, weight: 40 },
        ],
      },
    ],
  });
  const prior = {
    id: 'p',
    startedAt: '2026-12-10T21:00:00',
    finishedAt: '2026-12-10T22:00:00',
    exercises: [{ id: 'x', name: 'Bench Press', sets: [{ reps: 8, weight: 185 }] }],
  };
  const plain = buildShareModel(mk(false), [prior], 'cardiodemo', NOW);
  const withD = buildShareModel(mk(true), [prior], 'cardiodemo', NOW);
  assert.strictEqual(withD.setCount, plain.setCount, 'drops are not sets');
  assert.strictEqual(withD.volume - plain.volume, 540 + 460 + 270, 'lb lifted includes the logged drops');
  assert.strictEqual(withD.drops, 3);
  assert.ok(!('drops' in plain));
  const bench = withD.exercises[0];
  assert.strictEqual(bench.pr, 0, 'the 190 set is the PR, never a drop');
  assert.strictEqual(bench.best, 0);
  assert.deepStrictEqual(
    bench.sets[2].drops,
    [
      { weight: 135, reps: 4 },
      { weight: 115, reps: 4 },
    ],
    'an unlogged drop is left out',
  );
  const lp = layoutCard(plain, measure),
    ld = layoutCard(withD, measure);
  assert.ok(ld.height > lp.height, 'rows with drops grow');
  assert.ok(inBounds(ld), 'nothing leaves the card');
  const texts = ld.items.filter((i) => i.kind === 'text').map((i) => i.text);
  assert.ok(texts.includes('135') && texts.includes('×4') && texts.includes('45'), 'drop numbers drawn');
  assert.ok(texts.includes('drop'), 'key gains "drop"');
  assert.ok(!layoutCard(plain, measure).items.some((i) => i.text === 'drop'), 'no key entry without drops');
  // Round numbers over the superset are drawn at the same x with or without drops.
  const rx = (l) => l.items.filter((i) => i.kind === 'text' && /^[12]$/.test(i.text)).map((i) => Math.round(i.x));
  assert.deepStrictEqual(rx(ld), rx(lp));
  // The drop's numbers sit in the column of its own set (set 3 of bench).
  const col3 = ld.items.find((i) => i.kind === 'text' && i.text === '160').x;
  const d135 = ld.items.find((i) => i.kind === 'text' && i.text === '135');
  assert.ok(Math.abs(d135.left + d135.w / 2 - col3) < 60, 'under its set');
});

test('share card: a timed drop is two lines like its set, "↓ 0:30" over "50 lb", inside the card', async () => {
  const { buildShareModel, layoutCard } = await mod('shareCard.js');
  const s = {
    id: 't',
    startedAt: '2026-12-12T21:00:00',
    finishedAt: '2026-12-12T21:30:00',
    exercises: [
      {
        id: 'c',
        name: 'Farmer Carry',
        tracks: 'time_weight',
        sets: [{ duration: 40, weight: 70, drops: [{ duration: 30, weight: 50 }] }],
      },
    ],
  };
  const l = layoutCard(buildShareModel(s, [], 'u', new Date('2026-12-13')), measure);
  const t = (x) => l.items.find((i) => i.kind === 'text' && i.text === x);
  assert.ok(t('0:30') && t('50 lb'), 'both lines drawn');
  assert.ok(t('50 lb').y > t('0:30').y, 'weight under the time');
  assert.ok(
    Math.abs(t('50 lb').left + t('50 lb').w / 2 - (t('0:30').left + t('0:30').w / 2)) < 30,
    'centred in the column',
  );
  assert.ok(inBounds(l));
});

test('index.html: the add-drop link names the exercise and its set / round', () => {
  assert.match(html, /aria-label="add a drop to \$\{esc\(ex\.name\)\}, \$\{ex\.supersetId \? `round/);
});

test('index.html: a discarded edit deletes the drops it added; done deletes empty drops', () => {
  assert.match(html, /stopEditing\(\{ discard: true \}\)/, 'leaving edit mode without done discards');
  assert.match(html, /editNewDrops\.push\(\{ exId, setId, id \}\)/, 'editAddDrop remembers what it added');
  assert.match(html, /for \(const r of removes\)/, 'done deletes the removes');
});

test('index.html: drop handlers are exposed and drops.js is imported (stamped)', () => {
  assert.match(html, /from '\.\/js\/drops\.js\?v=dev'/);
  for (const fn of [
    'addDrop',
    'saveDrop',
    'removeDrop',
    'toggleDrops',
    'editAddDrop',
    'editRemoveDrop',
    'planDropAdd',
    'planDropsOn',
  ]) {
    assert.match(html, new RegExp(`\\b${fn},`), fn);
  }
  const stamp = fs.readFileSync(path.resolve(__dirname, '../../stamp-assets.sh'), 'utf8');
  assert.match(stamp, /frontend\/js\/drops\.js/);
});
