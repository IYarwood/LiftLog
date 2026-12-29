// Drop sets (Update 05): pure helpers (browser ES module; also imported by
// backend/test/drops-client.test.js).
//
// A drop is a child of one set, done straight after it with no rest:
// Bench 8 × 160 ↓ 4 × 135 ↓ 4 × 115. The API nests drops under their set
// (set.drops = [{ id, reps, weight, duration, savedAt, targetReps,
// targetWeight, targetDuration, dropIndex }]), so everything that walks
// exercise.sets (set numbers, next set, rounds, counts, PR / max / avg / best)
// sees normal sets only. Volume adds the drops in (js/shareCard.js).
// Only exercises that log a weight have drops: reps + lb and time + lb.
import { setFieldNumber } from './setFields.js?v=dev';
import { isTimed, hasWeight, parseDuration, fmtSecs, tracksOf } from './timed.js?v=dev';

export const MAX_DROPS = 3; // per set, as the server (backend/src/db/drops.js)
export const DROP_PCT = 0.15; // a suggested drop is about 15% lighter

export const canDrop = (tracks) => {
  const t = tracksOf(tracks);
  return t === 'reps_weight' || t === 'time_weight';
};
export const dropsOf = (s) => (s && Array.isArray(s.drops) ? s.drops : []);

// ~15% lighter, to the NEAREST 5 lb: 160 → 135 → 115, 100 → 85, 45 → 40.
// Always lighter than `w` (a 5 lb step at least); null when there is nothing
// lighter to suggest (no weight, or 5 lb and under).
export function suggestDrop(w) {
  const n = Number(w);
  if (!(n > 0)) return null;
  let s = Math.round((n * (1 - DROP_PCT)) / 5) * 5;
  if (s >= n) s = Math.floor((n - 0.01) / 5) * 5;
  return s > 0 ? s : null;
}

// A row's weight as it stands: typed, else saved, else its target (the
// placeholder). null when it has none.
export function rowWeight(r) {
  const w = setFieldNumber(r && r.weight);
  if (w !== null) return w;
  return r && r.targetWeight != null ? Number(r.targetWeight) : null;
}

// The weight the NEXT drop of set `s` starts from: ~15% under its last drop,
// else under the set itself. null when none can be suggested.
export function nextDropWeight(s) {
  const ds = dropsOf(s);
  const base = ds.length ? rowWeight(ds[ds.length - 1]) : rowWeight(s);
  return suggestDrop(base);
}

// What tapping "save" on a drop stores, or null if there is nothing to save.
// Blanks take the drop's targets (the placeholders: the plan's, or the
// suggested weight). A reps drop needs reps > 0 (0 × 135 is not a drop); a
// timed drop needs a time > 0. The weight may be blank (bodyweight).
export function dropSaveValues(d, tracks = 'reps_weight') {
  let w = setFieldNumber(d.weight);
  if (w === null && d.targetWeight != null) w = Number(d.targetWeight);
  w = w === null ? null : Math.round(w * 100) / 100;
  if (isTimed(tracks)) {
    let t = parseDuration(d.duration);
    if (t === null && d.targetDuration != null) t = d.targetDuration;
    if (!(t > 0)) return null;
    return hasWeight(tracks) ? { duration: t, weight: w } : { duration: t };
  }
  let reps = setFieldNumber(d.reps);
  if (reps === null && d.targetReps != null) reps = d.targetReps;
  if (!(reps > 0)) return null;
  return { reps, weight: w ?? 0 };
}

// "4 × 135", "4" (no weight), timed "0:30 × 50" / "0:30". Uses the stored /
// typed values, else the targets (a planned drop not done yet).
export function fmtDrop(d, tracks = 'reps_weight') {
  const w = rowWeight(d);
  const tail = w > 0 ? ` × ${w}` : '';
  if (isTimed(tracks)) {
    const t = parseDuration(d.duration) ?? d.targetDuration;
    return `${t > 0 ? fmtSecs(t) : '—'}${tail}`;
  }
  const r = setFieldNumber(d.reps) ?? d.targetReps;
  return `${r > 0 ? r : '—'}${tail}`;
}

// Soft check: is this drop heavier than its own set? (A hint, never a block.)
export function dropHeavier(d, s) {
  const dw = setFieldNumber(d.weight),
    sw = rowWeight(s);
  return dw !== null && sw !== null && dw > sw;
}

// Logged drops of a finished workout's set (reps > 0 or a time > 0).
export function loggedDrops(s, tracks) {
  return dropsOf(s).filter((d) => (isTimed(tracks) ? parseDuration(d.duration) > 0 : setFieldNumber(d.reps) > 0));
}
// How many logged drops an exercise has (history pill "↓2", "drops N").
export function dropCount(ex) {
  return (ex.sets || []).reduce((a, s) => a + loggedDrops(s, ex.tracks).length, 0);
}
// ─── Plans ───────────────────────────────────────────────────────────────────
// A plan exercise's drops: [{ reps|duration, weight }], dropsOn 'last'|'every'.
// "↓ 4 @ 135 ↓ 4 @ 115"; a bare drop (no reps): "↓ — @ 135"; timed "↓ 0:30 @ 50".
export function fmtPlanDrops(drops, timed = false) {
  return (drops || [])
    .map((d) => {
      const t = timed ? (d.duration > 0 ? fmtSecs(d.duration) : '—') : d.reps > 0 ? String(d.reps) : '—';
      const w = d.weight != null && d.weight !== '' ? ` @ ${Number(d.weight)}` : '';
      return `↓ ${t}${w}`;
    })
    .join(' ');
}
// Where the drops go, said plainly: "on the last set" / "on set 3" / "on every set".
export function dropsOnText(dropsOn, sets) {
  if (dropsOn === 'every') return 'on every set';
  return Number(sets) > 1 ? `on set ${Number(sets)}` : 'on the last set';
}
// The set indexes (0-based) of an N-set exercise that get the drops.
export function dropSetIndexes(sets, dropsOn) {
  const n = Number(sets) || 0;
  if (!n) return [];
  return dropsOn === 'every' ? Array.from({ length: n }, (_, i) => i) : [n - 1];
}

// A typed plan line's "drop" words, taken off before the usual parser runs.
// Per "+"-part ("Incline 2x10 @ 60 drop 6 @ 45 + Fly 2x12 @ 40"): the part
// without its drop words, its drops [{ target: '4'|null, weight: n|null }]
// and `every` ("every set" / "each" at the end). "+ drop" (a "+" before the
// word drop, then a target or the end) is a drop too, unless the library has
// an exercise named Drop. Returns { text, drops: [[...] per part], every }
// or null when a drop word is malformed (more than MAX_DROPS, bad numbers).
const DROP_RE =
  /\s+(?:\+\s*)?(?:drop\s*set|dropset|drop)(?:\s+(\d+(?::\d{1,2}){0,2}(?:\s*(?:s|secs?))?))?(?:\s*@\s*([\d.]+)|\s+([\d.]+)\s*(?:lbs?)?)?(?=\s|$|\+)/i;
export function splitDropWords(text, library = []) {
  let t =
    ' ' +
    String(text || '')
      .trim()
      .replace(/\s+/g, ' ');
  let every = false;
  const em = /\s+(?:on\s+)?(?:every\s+set|each\s+set|each|every)\s*$/i.exec(t);
  if (em && /drop/i.test(t)) {
    every = true;
    t = t.slice(0, em.index);
  }
  const hasDropExercise = library.some((n) => String(n).trim().toLowerCase() === 'drop');
  // Split on "+" before a name; "@ 25 + bw" (a superset's weights) is
  // joined back: a "bw…" piece only when the one before ends in "@ N".
  const pieces = [];
  for (const pc of t.split(/\s*\+\s*(?=[^\d\s])/)) {
    if (pieces.length && /^bw\b/i.test(pc) && /@\s*[\d.]+(?:\s*\+\s*[\d.]+)*\s*$/.test(pieces[pieces.length - 1]))
      pieces[pieces.length - 1] += ' + ' + pc;
    else pieces.push(pc);
  }
  const parts = [];
  for (const p of pieces) {
    if (!hasDropExercise && parts.length && /^(?:drop\s*set|dropset|drop)(?:\s|@|$)/i.test(p.trim())) {
      parts[parts.length - 1] += ' drop ' + p.trim().replace(/^(?:drop\s*set|dropset|drop)\s*/i, '');
      continue;
    }
    parts.push(p);
  }
  const outParts = [],
    allDrops = [];
  for (let p of parts) {
    const drops = [];
    let m;
    p = ' ' + p.trim();
    // Only after the "3x8" target: a name may hold the word ("Drop Push-Up").
    const tm = /\d+\s*[x×*]\s*\d+(?::\d{1,2}){0,2}/i.exec(p);
    const head = tm ? p.slice(0, tm.index + tm[0].length) : p;
    let rest = tm ? p.slice(head.length) : '';
    while ((m = DROP_RE.exec(rest))) {
      const target = m[1] ? m[1].trim() : null;
      const wRaw = m[2] ?? m[3];
      const weight = wRaw == null ? null : Number(wRaw);
      if (weight !== null && !(Number.isFinite(weight) && weight >= 0 && weight <= 9999.99)) return null;
      drops.push({ target, weight });
      rest = rest.slice(0, m.index) + rest.slice(m.index + m[0].length);
    }
    if (drops.length > MAX_DROPS) return { tooMany: true };
    outParts.push((head + rest).trim());
    allDrops.push(drops);
  }
  return { text: outParts.join(' + '), drops: allDrops, every, any: allDrops.some((d) => d.length) };
}

// Turn a part's typed drops into plan drops for exercise `e` (from the
// parser: { reps | duration, weight, tracks? }). A bare "drop" = one drop
// ~15% under the exercise's weight with blank reps. Each later drop with no
// weight is ~15% under the one before. Returns the drops, or null if a
// target is out of limits.
export function planDropsFor(e, typed) {
  const timed = e.duration != null;
  const out = [];
  let prev = e.weight;
  for (const d of typed) {
    let reps = null,
      duration = null;
    if (d.target != null) {
      if (timed) {
        const v = /^(\d+)\s*(?:s|secs?)$/i.exec(d.target);
        duration = v ? Number(v[1]) : d.target.includes(':') ? parseDuration(d.target) : Number(d.target);
        if (!(Number.isInteger(duration) && duration >= 1 && duration <= 35999)) return null;
      } else {
        if (!/^\d+$/.test(d.target)) return null;
        reps = Number(d.target);
        if (!(reps >= 1 && reps <= 100)) return null;
      }
    }
    const weight = d.weight != null ? d.weight : suggestDrop(prev);
    out.push(timed ? { duration, weight } : { reps, weight });
    prev = weight;
  }
  return out;
}
