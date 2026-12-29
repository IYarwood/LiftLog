// What an exercise tracks ("tracking type"), and the duration limits.
//
// Each type is a list of the set FIELDS it logs. Adding a type means adding
// an entry here, a column per new field, and the value to the CHECK
// constraints (migrations/2026-12-08-timed-sets.sql, then
// 2026-12-11-cardio.sql). The same table is in frontend/js/timed.js.
//
//   reps_weight  reps + lb   (the default; NULL in the database means this)
//   time         time
//   time_weight  time + lb   (the weight is optional, like every weight)
//   cardio       time + distance + incline (time required; the other two
//                optional). Pace is never stored: it is time / distance.
//                The distance unit is per exercise (UNITS below).
//
// exercises.tracks is the shared library's setting (anyone may change it, like
// the muscle group). session_exercises.tracks is a copy taken when the
// exercise is added to a workout, so changing the library later never changes
// how a logged workout reads, and nothing logged is ever rewritten.

const TRACKING = {
  reps_weight: { fields: ['reps', 'weight'], label: 'reps + lb' },
  time: { fields: ['duration'], label: 'time' },
  time_weight: { fields: ['duration', 'weight'], label: 'time + lb' },
  cardio: { fields: ['duration', 'distance', 'incline'], label: 'cardio' },
};
const TRACKS = Object.keys(TRACKING);
const DEFAULT_TRACKS = 'reps_weight';
// Every field any type can log (the set columns: reps, weight, duration_sec).
const ALL_FIELDS = ['reps', 'weight', 'duration', 'distance', 'incline'];

// A logged duration, in whole seconds: 0 .. 9:59:59 (sets.duration_sec).
// A planned target: 1 .. the same.
const MAX_DURATION = 35999;

// NULL / unknown → the default.
const tracksOf = (t) => (TRACKING[t] ? t : DEFAULT_TRACKS);
const fieldsOf = (t) => TRACKING[tracksOf(t)].fields;
const isTimed = (t) => fieldsOf(t).includes('duration');
const isCardio = (t) => tracksOf(t) === 'cardio';

// A cardio exercise's distance unit (exercises.distance_unit, copied to
// session_exercises.distance_unit). NULL = miles. Pace is shown per mile,
// per km, or per 500 m (the rower).
const UNITS = ['mi', 'km', 'm'];
const DEFAULT_UNIT = 'mi';
const unitOf = (u) => (UNITS.includes(u) ? u : DEFAULT_UNIT);
// Same contract as parseTracks: undefined = not sent, null = default.
function parseUnit(raw) {
  if (raw === undefined) return { unit: undefined };
  if (raw === null) return { unit: null };
  if (typeof raw === 'string') {
    const u = raw.trim().toLowerCase();
    if (UNITS.includes(u)) return { unit: u };
  }
  return { error: `unit must be one of: ${UNITS.join(', ')}` };
}
// Distance: 0 .. 99999.99 in the exercise's unit (NUMERIC(7,2)); incline:
// percent, 0 .. 40 (NUMERIC(4,1)).
const MAX_DISTANCE = 99999.99;
// A distance in `from` units as `to` units (2 dp), for a plan whose unit
// differs from the exercise's now. null if blank, or if it doesn't fit.
const TO_MI = { mi: 1, km: 1 / 1.609344, m: 1 / 1609.344 };
function convertDistance(d, from, to) {
  if (d === null || d === undefined) return null;
  const f = unitOf(from),
    t = unitOf(to);
  const v = f === t ? Number(d) : Math.round(((Number(d) * TO_MI[f]) / TO_MI[t]) * 100) / 100;
  return v > 0 && v <= MAX_DISTANCE ? v : null;
}
const MAX_INCLINE = 40;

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

module.exports = {
  TRACKING,
  TRACKS,
  DEFAULT_TRACKS,
  ALL_FIELDS,
  MAX_DURATION,
  MAX_DISTANCE,
  MAX_INCLINE,
  UNITS,
  DEFAULT_UNIT,
  unitOf,
  parseUnit,
  convertDistance,
  tracksOf,
  fieldsOf,
  isTimed,
  isCardio,
  parseTracks,
};
