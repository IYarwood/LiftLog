// Editing a FINISHED workout (browser ES module; uses setFields.js; also imported
// by backend/test/edit-draft-client.test.js).
//
// Nothing is autosaved while editing: typed values live in a local draft (a
// copy of the workout) and are only sent when the user taps "done". A finished
// workout's values are real logged lifts, so a half-typed value (100 on the
// way to 10000) must never reach the server. Leaving without "done" discards
// the draft.
import { setFieldError, fieldNumber } from './setFields.js?v=dev';
import { fieldsOf } from './timed.js?v=dev';

// Only the fields the exercise logs (reps + lb, time, time + lb, cardio: js/timed.js).
// A cardio interval's distance and incline are optional: blanking one that
// is stored clears it (null), unlike every other field.
const isBlank = (f, v) => fieldNumber(f, v) === null;
const norm = fieldNumber;

// A deep-enough copy of a workout for editing (the draft).
export function makeDraft(session) {
  return {
    ...session,
    exercises: (session.exercises || []).map((ex) => ({
      ...ex,
      // Drop sets (js/drops.js) are copied with their set.
      sets: (ex.sets || []).map((s) =>
        Array.isArray(s.drops) ? { ...s, drops: s.drops.map((d) => ({ ...d })) } : { ...s },
      ),
    })),
  };
}

// Compare the draft with the stored workout. Returns
//   { patches: [{ exId, setId, fields }], invalid: [{ exId, setId, message }],
//     removes: [{ exId, setId }] (only when there are some) }
// patches: one per set with changed fields, holding ONLY those fields (as
//   numbers). Unchanged fields are never sent.
// invalid: sets whose draft holds a value that can't be saved, or a blank
//   where a value is stored (a finished workout's value is fixed or the set
//   deleted, never cleared). "done" must refuse while this is non-empty.
// removes: drops (js/drops.js) with no reps (a timed one: no time) in the
//   draft — an "↓ add drop" never filled in, or one orphaned by an earlier
//   discarded edit. "done" deletes them; they never block it.
// Sets missing from either side (added/deleted, which happen immediately) are
// handled by their own calls; a set only in the draft compares against blanks.
export function draftChanges(original, draft) {
  const orig = new Map();
  // A set's drops are rows like it (same fields, same rules), plus: a drop
  // needs its reps (a timed one its time) — "Enter the drop's reps or delete it".
  const rows = (ex) =>
    (ex.sets || []).flatMap((s) => [
      s,
      ...(Array.isArray(s.drops) ? s.drops.map((d) => ({ ...d, isDrop: true })) : []),
    ]);
  for (const ex of original.exercises || []) for (const s of rows(ex)) orig.set(s.id, s);
  const patches = [],
    invalid = [],
    removes = [];
  for (const ex of draft.exercises || []) {
    for (const s of rows(ex)) {
      const o = orig.get(s.id) || { reps: null, weight: null, duration: null, distance: null, incline: null };
      const fields = {};
      const errors = [];
      const cardio = ex.tracks === 'cardio';
      for (const f of fieldsOf(ex.tracks)) {
        const err = setFieldError(f, s[f], cardio ? ex.unit : undefined);
        if (err) {
          errors.push(err);
          continue;
        }
        if (norm(f, s[f]) === norm(f, o[f])) continue;
        if (isBlank(f, s[f])) {
          if (f === 'distance' || f === 'incline') {
            fields[f] = null;
            continue;
          }
          errors.push(
            cardio && f === 'duration' ? 'Enter a time or delete the interval.' : 'Enter a value or delete the set.',
          );
          continue;
        }
        fields[f] = norm(f, s[f]);
      }
      if (s.isDrop) {
        const main = fieldsOf(ex.tracks).includes('duration') ? 'duration' : 'reps';
        if (!(norm(main, s[main]) > 0) && !setFieldError(main, s[main])) {
          // Never logged (an "↓ add drop" left empty): delete it. A LOGGED drop
          // cleared or zeroed is fixed or deleted by the user, never silently.
          if (!(norm(main, o[main]) > 0)) {
            removes.push({ exId: ex.id, setId: s.id });
            continue;
          }
          invalid.push({
            exId: ex.id,
            setId: s.id,
            message:
              main === 'duration' ? "Enter the drop's time or delete it." : "Enter the drop's reps or delete it.",
          });
          continue;
        }
      }
      if (errors.length) invalid.push({ exId: ex.id, setId: s.id, message: errors.join(' ') });
      else if (Object.keys(fields).length) patches.push({ exId: ex.id, setId: s.id, fields });
    }
  }
  return { patches, invalid, ...(removes.length ? { removes } : {}) };
}

// Has the user typed anything that differs from what's stored?
export function hasDraftChanges(original, draft) {
  const { patches, invalid } = draftChanges(original, draft);
  return patches.length > 0 || invalid.length > 0;
}
