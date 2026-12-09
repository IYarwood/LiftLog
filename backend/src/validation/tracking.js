// What an exercise tracks ("tracking type"), and the duration limits.
//
// Each type is a list of the set FIELDS it logs. Adding a type later (e.g.
// cardio: duration, pace, incline) means adding an entry here, a column per
// new field, and the value to the CHECK constraints from
// migrations/2026-12-08-timed-sets.sql. The same table is in
// frontend/js/timed.js.
//
//   reps_weight  reps + lb   (the default; NULL in the database means this)
//   time         time
//   time_weight  time + lb   (the weight is optional, like every weight)
//
// exercises.tracks is the shared library's setting (anyone may change it, like
// the muscle group). session_exercises.tracks is a copy taken when the
// exercise is added to a workout, so changing the library later never changes
// how a logged workout reads, and nothing logged is ever rewritten.

const TRACKING = {
  reps_weight: { fields: ['reps', 'weight'], label: 'reps + lb' },
  time:        { fields: ['duration'], label: 'time' },
  time_weight: { fields: ['duration', 'weight'], label: 'time + lb' },
};
const TRACKS = Object.keys(TRACKING);
const DEFAULT_TRACKS = 'reps_weight';
// Every field any type can log (the set columns: reps, weight, duration_sec).
const ALL_FIELDS = ['reps', 'weight', 'duration'];

// A logged duration, in whole seconds: 0 .. 9:59:59 (sets.duration_sec).
// A planned target: 1 .. the same.
const MAX_DURATION = 35999;

// NULL / unknown → the default.
const tracksOf = (t) => (TRACKING[t] ? t : DEFAULT_TRACKS);
const fieldsOf = (t) => TRACKING[tracksOf(t)].fields;
const isTimed = (t) => fieldsOf(t).includes('duration');

// For a request body field that may be absent (same contract as parseMuscleGroup):
//   undefined → { tracks: undefined } (not sent), null → { tracks: null }
//   (back to the default), a known type → { tracks }, else { error }.
function parseTracks(raw) {
  if (raw === undefined) return { tracks: undefined };
  if (raw === null) return { tracks: null };
  if (typeof raw === 'string') {
    const t = raw.trim().toLowerCase();
    if (TRACKING[t]) return { tracks: t };
  }
  return { error: `tracks must be one of: ${TRACKS.join(', ')}` };
}

module.exports = { TRACKING, TRACKS, DEFAULT_TRACKS, ALL_FIELDS, MAX_DURATION, tracksOf, fieldsOf, isTimed, parseTracks };
