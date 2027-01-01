// Plan substitutes (in case a station is taken), front-end side. Pure: no DOM.
// A plan exercise carries `substitutes` [{ name, reps?, duration?, weight? }]
// (backend/src/validation/plan.js); a started workout's exercise carries the
// same list as `planSubstitutes`, and `substitutedFor` once it stands in for
// the planned exercise (backend/src/db/substitutes.js).
import { isTimed, isCardio, hasWeight, fmtSecs } from './timed.js?v=dev';

// Same limit as the server (validation/plan.js MAX_SUBSTITUTES).
export const MAX_SUBSTITUTES = 3;

// What an exercise counts, for substitutes: 'cardio' | 'time' | 'reps'.
export const subKind = (tracks) => (isCardio(tracks) ? 'cardio' : isTimed(tracks) ? 'time' : 'reps');

// Can `subTracks` stand in for `mainTracks`? Cardio for cardio only, strength for strength.
export const canSubstitute = (mainTracks, subTracks) => isCardio(mainTracks) === isCardio(subTracks);

// The plan card's quiet line: "or Dumbbell Press, Smith Machine Bench" ('' when none).
export function subsLine(subs) {
  const names = (subs || []).map((s) => s && s.name).filter(Boolean);
  return names.length ? `or ${names.join(', ')}` : '';
}

// The targets a substitute gets in a live swap, the same rule as the server's:
// same kind → the planned reps / time (its own, when it has one), else its own
// reps / time (or none); its weight only when it logs a weight; cardio keeps
// the intervals. `row`: the first unsaved row's targets { reps, duration }.
// `orig`: on a substitute, the planned exercise's entry: a same-kind entry
// with no reps / time of its own takes the planned ones even when the rows
// being left are of the other kind (the server writes them into the list
// on the first swap: db/substitutes.js planSwap).
// Returns { reps, duration, weight } (null where none).
export function subTargets(fromTracks, subTracks, row, sub, orig = null) {
  if (isCardio(subTracks)) return { reps: null, duration: null, weight: null };
  const same = isTimed(fromTracks) === isTimed(subTracks);
  const timed = isTimed(subTracks);
  const own = timed ? sub.duration : sub.reps;
  const fromOrig = orig && sub.reps == null && sub.duration == null ? (timed ? orig.duration : orig.reps) : null;
  const planned = fromOrig != null ? fromOrig : same && row ? (timed ? row.duration : row.reps) : null;
  const main = own != null ? own : planned != null ? planned : null;
  return {
    reps: timed ? null : main,
    duration: timed ? main : null,
    weight: hasWeight(subTracks) && sub.weight != null ? sub.weight : null,
  };
}

// The swap sheet's line for a plan substitute: "3 sets left, 6 reps @ 70 lb",
// "2 sets left, 0:45", "3 intervals left"; `left` = unsaved rows that move.
export function subTargetText(left, fromTracks, subTracks, row, sub, orig = null) {
  const word = isCardio(subTracks) ? 'interval' : 'set';
  if (!left) return `no ${word}s left to move`;
  const t = subTargets(fromTracks, subTracks, row, sub, orig);
  const main = t.duration != null ? fmtSecs(t.duration) : t.reps != null ? `${t.reps} reps` : '';
  const w = t.weight != null ? ` @ ${Number(t.weight)} lb` : '';
  return `${left} ${word}${left === 1 ? '' : 's'} left${main ? `, ${main}` : ''}${w}`;
}

// History's line under a substitute: "sub for Bench Press, from Push Day".
export function subForLine(ex, planName) {
  if (!ex || !ex.substitutedFor) return '';
  return `sub for ${ex.substitutedFor}${planName ? `, from ${planName}` : ''}`;
}
