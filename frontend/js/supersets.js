// Supersets: pure helpers (browser ES module; also imported by
// backend/test/supersets-client.test.js).
//
// Exercises of a workout (or plan) that share a group id — `supersetId` on a
// session exercise, `group` in the plan editor's draft — and sit next to each
// other are ONE superset, done back to back. Sets stay per exercise; a
// "round" is just set n of every exercise in the group. Same rules as the
// server (backend/src/db/supersets.js): a group is contiguous and has at
// least 2 exercises, otherwise it isn't a group.
import { setFieldNumber } from './setFields.js?v=dev';
import { parseDuration, fmtTimedSet, fmtCardioSet, hasWeight, isCardio } from './timed.js?v=dev';

// Does a row hold its main value: reps, or (timed) a time?
const hasMain = (s) => setFieldNumber(s.reps) > 0 || parseDuration(s.duration) > 0;

const keyOf = (e, field) => (e && e[field] != null && e[field] !== '' ? e[field] : null);

// Put exercise `e` in group `g` (null = none). A change of group drops its
// roundOffset: the offset only lines it up inside the group it was swapped
// into (the server clears it the same way).
export function setGroup(e, g, field = 'supersetId') {
  if (keyOf(e, field) !== g) delete e.roundOffset;
  e[field] = g;
}

// [{ group: id|null, exercises: [...] }] in order: each run of 2+ neighbours
// with the same id is one unit; everything else is a unit of one.
export function supersetUnits(list, field = 'supersetId') {
  const units = [];
  let i = 0;
  while (i < (list || []).length) {
    const g = keyOf(list[i], field);
    let j = i;
    if (g !== null) while (j + 1 < list.length && keyOf(list[j + 1], field) === g) j++;
    if (j > i) units.push({ group: g, exercises: list.slice(i, j + 1) });
    else units.push({ group: null, exercises: [list[i]] });
    i = j + 1;
  }
  return units;
}

// Put the rules back after a local change (mutates `list`): a lone group id
// is cleared; an id reused by two separate runs gets `makeId()` on the later.
export function normalizeGroups(list, makeId, field = 'supersetId') {
  const used = new Set();
  let i = 0;
  while (i < list.length) {
    const g = keyOf(list[i], field);
    if (g === null) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < list.length && keyOf(list[j + 1], field) === g) j++;
    let want = g;
    if (j === i) want = null;
    else if (used.has(g)) want = makeId();
    if (want !== null) used.add(want);
    for (let k = i; k <= j; k++) setGroup(list[k], want, field);
    i = j + 1;
  }
  return list;
}

// "Dips + Push-Up"
export const supersetTitle = (exs) => exs.map((e) => e.name).join(' + ');

// The unit (index into units) holding exercise `id`.
export function unitIndexOf(units, id) {
  return units.findIndex((u) => u.exercises.some((e) => e.id === id));
}

// Link the unit holding `leftId` with the unit right after it. The joined
// group keeps the left (else right) unit's id, else `newId`. Mutates `list`.
export function linkWithNext(list, leftId, newId, field = 'supersetId') {
  const units = supersetUnits(list, field);
  const i = unitIndexOf(units, leftId);
  if (i < 0 || i + 1 >= units.length) return false;
  const g = units[i].group || units[i + 1].group || newId;
  for (const e of [...units[i].exercises, ...units[i + 1].exercises]) setGroup(e, g, field);
  return true;
}

// Cut a group between exercise `rightId` and the one before it: the part from
// `rightId` on gets `newId` (a part of one is just an exercise again).
export function unlinkBefore(list, rightId, newId, field = 'supersetId') {
  const k = list.findIndex((e) => e.id === rightId);
  if (k <= 0) return false;
  const g = keyOf(list[k], field);
  if (g === null || keyOf(list[k - 1], field) !== g) return false;
  for (let j = k; j < list.length && keyOf(list[j], field) === g; j++) setGroup(list[j], newId, field);
  normalizeGroups(list, () => newId + '_', field);
  return true;
}

// Unlink every exercise of group `g` (mutates).
export function splitGroup(list, g, field = 'supersetId') {
  for (const e of list) if (keyOf(e, field) === g) setGroup(e, null, field);
}

// Move the unit holding `id` one unit up (dir -1) or down (+1); returns the
// new list (a superset moves as one block), or null if it can't move.
export function moveUnit(list, id, dir, field = 'supersetId') {
  const units = supersetUnits(list, field);
  const i = unitIndexOf(units, id),
    j = i + dir;
  if (i < 0 || j < 0 || j >= units.length) return null;
  [units[i], units[j]] = [units[j], units[i]];
  return units.flatMap((u) => u.exercises);
}

// Insert `item` right after the unit holding `anchorId` (mutates; returns the index).
export function insertAfterUnit(list, anchorId, item, field = 'supersetId') {
  const units = supersetUnits(list, field);
  const i = unitIndexOf(units, anchorId);
  const end = i < 0 ? list.length : units.slice(0, i + 1).reduce((n, u) => n + u.exercises.length, 0);
  list.splice(end, 0, item);
  return end;
}

// What PUT /sessions/:id/exercises/order sends: { exId: groupId } for linked
// exercises only.
export function supersetMap(list) {
  const out = {};
  for (const u of supersetUnits(list)) if (u.group) for (const e of u.exercises) out[e.id] = u.group;
  return out;
}

// Rounds of a superset: round n holds set n of each exercise (null where an
// exercise has fewer sets: a half round). An exercise with `roundOffset` k
// (it replaced one mid-superset by a swap) starts at round k + 1.
const offsetOf = (e) => (e && e.roundOffset > 0 ? e.roundOffset : 0);
export function supersetRoundCount(exs) {
  return Math.max(0, ...exs.map((e) => offsetOf(e) + (e.sets || []).length));
}
export function supersetRounds(exs) {
  const n = supersetRoundCount(exs);
  const rounds = [];
  for (let i = 0; i < n; i++) {
    const cells = exs.map((e) => {
      const k = i - offsetOf(e);
      const set = k >= 0 ? (e.sets || [])[k] : null;
      return set ? { ex: e, set, k } : null;
    });
    rounds.push({ index: i, cells, half: cells.some((c) => !c) });
  }
  return rounds;
}
// Rows to add when exercise `joinerId` joins a superset (the group `exs`,
// joiner included), so the superset starts with whole rounds:
//  - the joiner gets the rounds the rest of the group already has (at least
//    one), so its rounds never show "—" for it;
//  - any member with no rows at all (an exercise with 0 sets, "+ superset"
//    tapped on it) gets every round: never a half round holding only the
//    exercise just added.
// -> [{ id, add }] with add > 0, in group order.
const rowsOf = (e) => offsetOf(e) + (e.sets || []).length;
export function joinTopUps(exs, joinerId) {
  const rest = exs.filter((e) => e.id !== joinerId);
  const forJoiner = Math.max(1, supersetRoundCount(rest));
  const all = Math.max(forJoiner, supersetRoundCount(exs));
  return exs
    .map((e) => {
      const want = e.id === joinerId ? forJoiner : rowsOf(e) === 0 ? all : 0;
      return { id: e.id, add: Math.max(0, want - rowsOf(e)) };
    })
    .filter((x) => x.add > 0);
}

// A round is done when every set in it is saved.
export const roundDone = (r) => r.cells.every((c) => !c || !!c.set.savedAt);

// Weight to suggest for set `i` of `ex`: the weight of its previous round
// (typed or saved), when that was > 0. Else null (the row's own target, if
// any, stays the suggestion).
export function carryWeight(ex, i) {
  const prev = i > 0 ? (ex.sets || [])[i - 1] : null;
  const w = prev ? setFieldNumber(prev.weight) : null;
  return w > 0 ? w : null;
}

// FINISH: superset rows with reps (or a time) typed and the weight left blank get the
// weight their placeholder showed (the previous round's), as "save" would
// store. All computed from the state BEFORE any is written, so a fill never
// feeds the next round's (that placeholder was blank). -> [{ exId, setId, weight }]
export function carryFills(list) {
  const out = [];
  for (const u of supersetUnits(list)) {
    if (!u.group) continue;
    for (const ex of u.exercises) {
      (ex.sets || []).forEach((s, k) => {
        if (s.savedAt || !hasMain(s) || setFieldNumber(s.weight) !== null) return;
        if (!hasWeight(ex.tracks)) return; // logs no weight (time only, cardio)
        const w = carryWeight(ex, k);
        if (w > 0) out.push({ exId: ex.id, setId: s.id, weight: w });
      });
    }
  }
  return out;
}

// One history/share cell: "8 × 135", or "10" for bodyweight / no weight;
// a timed set "0:35 × 10" / "0:35"; a cardio interval (pass the exercise)
// "20:00 · 1.5 mi · 8%".
export function roundCell(set, ex = null) {
  if (!set) return '—';
  if (ex && isCardio(ex.tracks)) return fmtCardioSet(set, ex.unit);
  if (parseDuration(set.duration) > 0) return fmtTimedSet(set);
  const r = setFieldNumber(set.reps),
    w = setFieldNumber(set.weight);
  if (!(r > 0) && !(w > 0)) return '—';
  return w > 0 ? `${r > 0 ? r : 0} × ${Math.round(w * 100) / 100}` : String(r);
}
