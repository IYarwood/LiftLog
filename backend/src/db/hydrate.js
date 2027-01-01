const pool = require('./pool');
const { tracksOf, unitOf, isCardio } = require('../validation/tracking');
const { nestSets } = require('./drops');

// sets.weight is NUMERIC(6,2), which node-postgres returns as a string
// ("225.00"). Send it as a JSON number (225, 225.5, 102.25) so every client
// view shows it without trailing zeros. null stays null.
function toWeight(w) {
  return w === null || w === undefined ? null : Number(w);
}

// Cardio (validation/tracking.js): a set's distance (in the exercise's unit)
// and incline (%), and their planned targets; the exercise's unit. Only on a
// cardio exercise, so other exercises' JSON is unchanged. NUMERIC -> number.
function cardioSetFields(tracks, s) {
  if (!isCardio(tracks)) return {};
  return {
    distance: toWeight(s.distance),
    incline: toWeight(s.incline),
    targetDistance: toWeight(s.target_distance),
    targetIncline: toWeight(s.target_incline),
  };
}
function cardioExFields(ex) {
  return isCardio(ex.tracks) ? { unit: unitOf(ex.distance_unit) } : {};
}

// Plan substitutes (routes/plans.js start, the swap route): the plan's stand-ins
// for this exercise, and the planned exercise it stands in for. Only present
// when set, so other exercises' JSON is unchanged.
function planExFields(ex) {
  return {
    ...(Array.isArray(ex.plan_substitutes) && ex.plan_substitutes.length
      ? { planSubstitutes: ex.plan_substitutes }
      : {}),
    ...(ex.substituted_for ? { substitutedFor: ex.substituted_for } : {}),
  };
}

// One set row -> its JSON (a drop gets the same fields; db/drops.js nests it).
function setJson(tracks, s) {
  return {
    id: s.id,
    reps: s.reps,
    weight: toWeight(s.weight),
    savedAt: s.saved_at,
    // Set rows created from a plan carry its target (else null), see routes/plans.js.
    targetReps: s.target_reps ?? null,
    targetWeight: toWeight(s.target_weight),
    // Timed sets: seconds (null otherwise); planned rows' target time.
    duration: s.duration_sec ?? null,
    targetDuration: s.target_duration ?? null,
    ...cardioSetFields(tracks, s),
  };
}

// Hydrate many already-fetched session rows (exercises + sets) in two queries
// total, instead of one round-trip per session/exercise. Output shape matches
// hydrateSession() in routes/sessions/shared.js, plus `username` when the row has one.
async function hydrateSessions(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);

  const exRes = await pool.query(
    'SELECT * FROM session_exercises WHERE session_id = ANY($1) ORDER BY position ASC, created_at ASC, id ASC',
    [ids],
  );
  const exIds = exRes.rows.map((e) => e.id);
  const setRes = exIds.length
    ? await pool.query(
        'SELECT * FROM sets WHERE session_exercise_id = ANY($1) ORDER BY position ASC, created_at ASC, id ASC',
        [exIds],
      )
    : { rows: [] };

  // Drops are nested under their set (db/drops.js), never listed as sets.
  const rowsByEx = new Map();
  for (const s of setRes.rows) {
    if (!rowsByEx.has(s.session_exercise_id)) rowsByEx.set(s.session_exercise_id, []);
    rowsByEx.get(s.session_exercise_id).push(s);
  }
  const exBySession = new Map();
  for (const ex of exRes.rows) {
    if (!exBySession.has(ex.session_id)) exBySession.set(ex.session_id, []);
    exBySession.get(ex.session_id).push({
      id: ex.id,
      name: ex.name,
      // What it logs (validation/tracking.js), as copied when it was added.
      tracks: tracksOf(ex.tracks),
      ...cardioExFields(ex),
      ...(ex.superset_id ? { supersetId: ex.superset_id } : {}), // only when linked
      ...(ex.superset_id && ex.round_offset > 0 ? { roundOffset: ex.round_offset } : {}),
      ...planExFields(ex),
      sets: nestSets(rowsByEx.get(ex.id) || [], (s) => setJson(ex.tracks, s)),
    });
  }

  return rows.map((r) => {
    const out = {
      id: r.id,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      editedAt: r.edited_at || null,
      exercises: exBySession.get(r.id) || [],
    };
    // The plan it was started from (a snapshot of its name); only when known.
    if (r.plan_name) out.planName = r.plan_name;
    if (r.username !== undefined) out.username = r.username;
    return out;
  });
}

module.exports = { hydrateSessions, toWeight, cardioSetFields, cardioExFields, planExFields, setJson };
