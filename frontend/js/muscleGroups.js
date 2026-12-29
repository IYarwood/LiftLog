// Muscle groups: pure helpers (browser ES module; also imported by
// backend/test/muscle-groups-client.test.js).
//
// Every library exercise has exactly one group from a fixed list. The server
// stores it in exercises.muscle_group (backend/src/validation/muscleGroup.js
// has the same list); null there means "no group yet" and shows as misc.
// "all" is only a filter chip, never a group.

export const MUSCLE_GROUPS = ['chest', 'back', 'shoulders', 'arms', 'quads', 'hams/glutes', 'core', 'cardio', 'misc'];
export const CHIPS = ['all', ...MUSCLE_GROUPS];
const key = (name) =>
  String(name ?? '')
    .trim()
    .toLowerCase();

// Library index from GET /api/exercises?groups=1 ([{ name, group }], or plain names).
// Returns { names: string[] (as given, A to Z), groups: Map(lower name -> group|null) }.
export function libraryFrom(list) {
  const names = [],
    groups = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    // A plain name (the old GET /exercises shape, e.g. from a server that
    // isn't updated yet) counts as an exercise with no group.
    const e = typeof item === 'string' ? { name: item, group: null } : item;
    if (!e || typeof e.name !== 'string') continue;
    names.push(e.name);
    groups.set(key(e.name), MUSCLE_GROUPS.includes(e.group) ? e.group : null);
  }
  return { names, groups };
}

// The group an exercise shows under: its group, 'misc' when it has none, or
// undefined when the name isn't in the library at all (e.g. renamed since a
// workout was logged).
export function groupFor(groups, name) {
  const k = key(name);
  if (!groups || !groups.has(k)) return undefined;
  return groups.get(k) || 'misc';
}

const matches = (name, q) => !q || name.toLowerCase().includes(q);

// The add-exercise sheet. `chip` is 'all' or a group; `query` the search text.
//   main:   names to list first (A to Z; inside the chip when one is on)
//   others: with a chip on and a search typed, matches from other groups
//   inChip: how many exercises the chip holds (ignores the search)
//   total:  the whole library
export function sheetView(names, groups, chip, query) {
  const q = key(query);
  const all = names || [];
  if (!chip || chip === 'all') {
    return { main: all.filter((n) => matches(n, q)), others: [], inChip: all.length, total: all.length };
  }
  const inG = (n) => (groupFor(groups, n) || 'misc') === chip;
  return {
    main: all.filter((n) => inG(n) && matches(n, q)),
    others: q ? all.filter((n) => !inG(n) && matches(n, q)) : [],
    inChip: all.filter(inG).length,
    total: all.length,
  };
}

// How many exercises each chip holds: { all, chest, back, ... }.
export function chipCounts(names, groups) {
  const c = Object.fromEntries(CHIPS.map((g) => [g, 0]));
  for (const n of names || []) {
    c.all++;
    c[groupFor(groups, n) || 'misc']++;
  }
  return c;
}

// The exercises page: sections in the fixed group order.
// chip 'all' -> every group that has a match; a group chip -> just that one
// (even when empty, so the page can say so). `keep` names always show (the row
// being edited / just changed), inside the section they belong to, or in the
// viewed one if they've moved out of it.
export function manageSections(names, groups, chip, query, keep = []) {
  const q = key(query);
  const kept = new Set(keep.filter(Boolean));
  const show = (n) => matches(n, q) || kept.has(n);
  const gOf = (n) => groupFor(groups, n) || 'misc';
  if (chip && chip !== 'all') {
    return [{ group: chip, names: (names || []).filter((n) => (gOf(n) === chip && show(n)) || kept.has(n)) }];
  }
  return MUSCLE_GROUPS.map((g) => ({ group: g, names: (names || []).filter((n) => gOf(n) === g && show(n)) })).filter(
    (s) => s.names.length,
  );
}

// The groups a logged workout hit, in the fixed order, e.g. ['chest',
// 'shoulders', 'arms']. Exercises with no group (misc) or no longer in the
// library are left out: the line is a summary, not a list.
export function workoutGroups(exercises, groups) {
  const hit = new Set();
  for (const e of exercises || []) {
    const g = groupFor(groups, e && e.name);
    if (g && g !== 'misc') hit.add(g);
  }
  return MUSCLE_GROUPS.filter((g) => hit.has(g));
}

// Last chip used in the add sheet (per device). Storage can be missing or
// throw (private mode, blocked site data): fall back to 'all'.
const CHIP_KEY = 'liftlog.addChip';
export function loadChip(storage) {
  try {
    const v = storage && storage.getItem(CHIP_KEY);
    return CHIPS.includes(v) ? v : 'all';
  } catch {
    return 'all';
  }
}
export function saveChip(storage, chip) {
  try {
    if (storage && CHIPS.includes(chip)) storage.setItem(CHIP_KEY, chip);
  } catch {
    /* ignore */
  }
}
