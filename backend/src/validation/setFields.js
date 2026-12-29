// Validation for PATCH /api/sessions/:id/exercises/:exId/sets/:setId.
// Values that the columns can't hold (sets.reps INTEGER, sets.weight
// NUMERIC(6,2)) must be a 400, not a database error (500) — the client retries
// 5xx saves, so a 500 for bad input would be retried forever.
// The frontend applies the same limits before sending (frontend/js/setFields.js).

const { MAX_DURATION, MAX_DISTANCE, MAX_INCLINE } = require('./tracking');

const MAX_REPS = 9999;
const MAX_WEIGHT = 9999.99; // NUMERIC(6,2): 4 digits before the point

// One numeric field of the body. Numbers may arrive as numbers or numeric
// strings (raw <input> values). Returns:
//   { omit: true }   not in the body → keep the stored value
//   { value: null }  null or blank   → clear the stored value
//   { value: n }     a finite number (range not checked here)
//   { bad: true }    anything else
function readNumber(body, key) {
  if (!Object.prototype.hasOwnProperty.call(body, key) || body[key] === undefined) return { omit: true };
  const v = body[key];
  if (v === null) return { value: null };
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return { value: null };
    // Plain decimal digits only: Number() alone would also take "1e3",
    // "0x10", "0b11", "+5" (same rule as frontend/js/setFields.js).
    if (!/^\d*\.?\d*$/.test(t) || !/\d/.test(t)) return { bad: true };
    return { value: Number(t) };
  }
  if (typeof v === 'number' && Number.isFinite(v)) return { value: v };
  return { bad: true };
}

// Strict ISO-8601 date-time with an explicit zone, e.g. what the browser's
// Date#toISOString() sends: 2026-11-22T01:00:00.000Z or …+02:00. Seconds and
// fraction are optional. Date.parse alone is too lenient: it takes "2020" and
// rolls "2026-02-31" into March, and Postgres rejects some of what it takes
// (a 500), so the calendar date is checked explicitly.
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
function isIsoDateTime(s) {
  const m = typeof s === 'string' && ISO_DATETIME.exec(s);
  if (!m) return false;
  const [, y, mo, d, h, mi, sec = '0', , oh = '0', om = '0'] = m;
  const day = new Date(Date.UTC(+y, +mo - 1, +d));
  return (
    +y >= 1 &&
    day.getUTCFullYear() === +y &&
    day.getUTCMonth() === +mo - 1 &&
    day.getUTCDate() === +d &&
    +h <= 23 &&
    +mi <= 59 &&
    +sec <= 59 &&
    +oh <= 14 &&
    +om <= 59
  );
}

// Returns { fields } holding only the keys to change (null = clear it), or
// { error } with a message for a 400.
//   reps / weight: omitted → unchanged; null or '' → cleared; else validated.
//   duration: seconds, a whole number 0–MAX_DURATION (sets.duration_sec);
//     same omit/clear rules. Which fields an exercise may use is checked by
//     the route (validation/tracking.js), not here.
//   distance / incline (cardio): 0–99999.99 (2 dp) / 0–40 % (1 dp); same rules.
//   savedAt: omitted or null → unchanged (a saved set can't be un-saved).
function parseSetFields(body) {
  body = body && typeof body === 'object' ? body : {};
  const fields = {};

  const reps = readNumber(body, 'reps');
  if (
    reps.bad ||
    (reps.value != null && !(Number.isInteger(reps.value) && reps.value >= 0 && reps.value <= MAX_REPS))
  ) {
    return { error: `reps must be a whole number from 0 to ${MAX_REPS}` };
  }
  if (!reps.omit) fields.reps = reps.value;

  const weight = readNumber(body, 'weight');
  if (weight.value != null) {
    // Postgres rounds to 2 decimals on insert, so check the rounded value
    // (9999.995 would round to 10000.00 and overflow).
    weight.value = Math.round(weight.value * 100) / 100;
  }
  if (weight.bad || (weight.value != null && !(weight.value >= 0 && weight.value <= MAX_WEIGHT))) {
    return { error: `weight must be a number from 0 to ${MAX_WEIGHT}` };
  }
  if (!weight.omit) fields.weight = weight.value;

  const duration = readNumber(body, 'duration');
  if (
    duration.bad ||
    (duration.value != null &&
      !(Number.isInteger(duration.value) && duration.value >= 0 && duration.value <= MAX_DURATION))
  ) {
    return { error: `duration must be a whole number of seconds from 0 to ${MAX_DURATION}` };
  }
  if (!duration.omit) fields.duration = duration.value;

  // Cardio: distance in the exercise's unit (2 dp), incline in % (1 dp).
  const distance = readNumber(body, 'distance');
  if (
    distance.bad ||
    (distance.value != null && !(distance.value >= 0 && Math.round(distance.value * 100) / 100 <= MAX_DISTANCE))
  ) {
    return { error: `distance must be a number from 0 to ${MAX_DISTANCE}` };
  }
  if (!distance.omit) fields.distance = distance.value == null ? null : Math.round(distance.value * 100) / 100;
  const incline = readNumber(body, 'incline');
  if (incline.bad || (incline.value != null && !(incline.value >= 0 && incline.value <= MAX_INCLINE))) {
    return { error: `incline must be a number from 0 to ${MAX_INCLINE} (%)` };
  }
  if (!incline.omit) fields.incline = incline.value == null ? null : Math.round(incline.value * 10) / 10;

  if (body.savedAt !== undefined && body.savedAt !== null) {
    if (!isIsoDateTime(body.savedAt)) {
      return { error: 'savedAt must be an ISO-8601 date-time, e.g. 2026-11-22T01:00:00.000Z' };
    }
    fields.savedAt = body.savedAt;
  }
  return { fields };
}

module.exports = { MAX_REPS, MAX_WEIGHT, MAX_DURATION, MAX_DISTANCE, MAX_INCLINE, parseSetFields, isIsoDateTime };
