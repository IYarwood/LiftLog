// Tests for the frontend's muscle-group helpers (frontend/js/muscleGroups.js):
// the add sheet's chip + search filtering, the exercises page's sections,
// chip counts, the history line, and the remembered chip.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js/muscleGroups.js')).href);

const LIST = [
  { name: 'Barbell Row', group: 'back' },
  { name: 'Bench Press', group: 'chest' },
  { name: 'Cable Row', group: 'back' },
  { name: 'Dumbbell Press', group: 'chest' },
  { name: 'Farmer Carry', group: null },
  { name: 'Leg Press', group: 'quads' },
  { name: 'Overhead Press', group: 'shoulders' },
  { name: 'Sled Push', group: 'misc' },
  { name: 'Weird', group: 'legs' }, // not a known group: treated as none
];

test('the list matches the backend, all first for chips', async () => {
  const m = await load();
  const { MUSCLE_GROUPS } = require('../src/validation/muscleGroup');
  assert.deepStrictEqual(m.MUSCLE_GROUPS, MUSCLE_GROUPS);
  assert.deepStrictEqual(m.CHIPS, ['all', ...MUSCLE_GROUPS]);
});

test('libraryFrom + groupFor: null/unknown group = misc, unknown name = undefined, any case', async () => {
  const { libraryFrom, groupFor } = await load();
  const { names, groups } = libraryFrom(LIST);
  assert.deepStrictEqual(
    names,
    LIST.map((e) => e.name),
  );
  assert.strictEqual(groupFor(groups, 'bench press'), 'chest');
  assert.strictEqual(groupFor(groups, '  BARBELL ROW '), 'back');
  assert.strictEqual(groupFor(groups, 'Farmer Carry'), 'misc');
  assert.strictEqual(groupFor(groups, 'Sled Push'), 'misc');
  assert.strictEqual(groupFor(groups, 'Weird'), 'misc');
  assert.strictEqual(groupFor(groups, 'Renamed Long Ago'), undefined);
  assert.deepStrictEqual(libraryFrom(null), { names: [], groups: new Map() });
  assert.deepStrictEqual(libraryFrom([null, { name: 5 }]).names, []);
});

test('libraryFrom accepts the plain-name shape (no groups yet): every name is misc', async () => {
  const { libraryFrom, groupFor, sheetView } = await load();
  const { names, groups } = libraryFrom(['Bench Press', 'Squat']);
  assert.deepStrictEqual(names, ['Bench Press', 'Squat']);
  assert.strictEqual(groupFor(groups, 'squat'), 'misc');
  assert.deepStrictEqual(sheetView(names, groups, 'all', '').main, ['Bench Press', 'Squat']);
  assert.deepStrictEqual(libraryFrom(['A', { name: 'B', group: 'back' }]).names, ['A', 'B']);
});

test('sheetView "all": A to Z, search filters, no other-groups block', async () => {
  const { libraryFrom, sheetView } = await load();
  const { names, groups } = libraryFrom(LIST);
  assert.deepStrictEqual(sheetView(names, groups, 'all', ''), { main: names, others: [], inChip: 9, total: 9 });
  assert.deepStrictEqual(sheetView(names, groups, 'all', ' PRESS ').main, [
    'Bench Press',
    'Dumbbell Press',
    'Leg Press',
    'Overhead Press',
  ]);
});

test('sheetView chip only: just that group, with counts for the footer', async () => {
  const { libraryFrom, sheetView } = await load();
  const { names, groups } = libraryFrom(LIST);
  assert.deepStrictEqual(sheetView(names, groups, 'back', ''), {
    main: ['Barbell Row', 'Cable Row'],
    others: [],
    inChip: 2,
    total: 9,
  });
  // misc holds both "no group" and explicit misc (and unknown values)
  assert.deepStrictEqual(sheetView(names, groups, 'misc', '').main, ['Farmer Carry', 'Sled Push', 'Weird']);
});

test('sheetView chip + search: searches inside the chip, other groups underneath', async () => {
  const { libraryFrom, sheetView } = await load();
  const { names, groups } = libraryFrom(LIST);
  const v = sheetView(names, groups, 'chest', 'press');
  assert.deepStrictEqual(v.main, ['Bench Press', 'Dumbbell Press']);
  assert.deepStrictEqual(v.others, ['Leg Press', 'Overhead Press']);
  assert.strictEqual(v.inChip, 2);
  // no match in the chip: everything found is "in other groups"
  const w = sheetView(names, groups, 'core', 'row');
  assert.deepStrictEqual(w, { main: [], others: ['Barbell Row', 'Cable Row'], inChip: 0, total: 9 });
});

test('sheetView empty group: nothing listed, inChip 0', async () => {
  const { libraryFrom, sheetView } = await load();
  const { names, groups } = libraryFrom(LIST);
  assert.deepStrictEqual(sheetView(names, groups, 'core', ''), { main: [], others: [], inChip: 0, total: 9 });
});

test('chipCounts', async () => {
  const { libraryFrom, chipCounts } = await load();
  const { names, groups } = libraryFrom(LIST);
  assert.deepStrictEqual(chipCounts(names, groups), {
    all: 9,
    chest: 2,
    back: 2,
    shoulders: 1,
    arms: 0,
    quads: 1,
    'hams/glutes': 0,
    core: 0,
    cardio: 0,
    misc: 3,
  });
});

test('manageSections: fixed group order, empty groups skipped, search applies', async () => {
  const { libraryFrom, manageSections } = await load();
  const { names, groups } = libraryFrom(LIST);
  const secs = manageSections(names, groups, 'all', '');
  assert.deepStrictEqual(
    secs.map((x) => x.group),
    ['chest', 'back', 'shoulders', 'quads', 'misc'],
  );
  assert.deepStrictEqual(secs[0].names, ['Bench Press', 'Dumbbell Press']);
  assert.deepStrictEqual(manageSections(names, groups, 'all', 'row'), [
    { group: 'back', names: ['Barbell Row', 'Cable Row'] },
  ]);
});

test('manageSections with a chip: one section (even empty); kept rows stay visible', async () => {
  const { libraryFrom, manageSections } = await load();
  const { names, groups } = libraryFrom(LIST);
  assert.deepStrictEqual(manageSections(names, groups, 'core', ''), [{ group: 'core', names: [] }]);
  assert.deepStrictEqual(manageSections(names, groups, 'back', 'cable'), [{ group: 'back', names: ['Cable Row'] }]);
  // Barbell Row is being edited (filter no longer matches) and Bench Press was
  // just moved out of "back": both still show in the viewed section.
  assert.deepStrictEqual(manageSections(names, groups, 'back', 'cable', ['Barbell Row', 'Bench Press', null]), [
    { group: 'back', names: ['Barbell Row', 'Bench Press', 'Cable Row'] },
  ]);
  // In "all", a kept row shows in its own group's section, filter or not.
  const all = manageSections(names, groups, 'all', 'zzz', ['Leg Press']);
  assert.deepStrictEqual(all, [{ group: 'quads', names: ['Leg Press'] }]);
});

test('workoutGroups: fixed order, de-duplicated, misc and unknown names left out', async () => {
  const { libraryFrom, workoutGroups } = await load();
  const { groups } = libraryFrom(LIST);
  const ex = (name) => ({ name, sets: [] });
  assert.deepStrictEqual(
    workoutGroups(
      [ex('overhead press'), ex('Bench Press'), ex('Dumbbell Press'), ex('Farmer Carry'), ex('Gone'), ex('Cable Row')],
      groups,
    ),
    ['chest', 'back', 'shoulders'],
  );
  assert.deepStrictEqual(workoutGroups([ex('Sled Push')], groups), []);
  assert.deepStrictEqual(workoutGroups(undefined, groups), []);
});

test('loadChip / saveChip: remembered per device, safe when storage throws or is missing', async () => {
  const { loadChip, saveChip } = await load();
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.strictEqual(loadChip(storage), 'all');
  saveChip(storage, 'back');
  assert.strictEqual(loadChip(storage), 'back');
  saveChip(storage, 'legs'); // not a chip: ignored
  assert.strictEqual(loadChip(storage), 'back');
  store.set('liftlog.addChip', 'garbage');
  assert.strictEqual(loadChip(storage), 'all');
  const broken = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('denied');
    },
  };
  assert.strictEqual(loadChip(broken), 'all');
  assert.doesNotThrow(() => saveChip(broken, 'chest'));
  assert.strictEqual(loadChip(null), 'all');
  assert.doesNotThrow(() => saveChip(undefined, 'chest'));
});
