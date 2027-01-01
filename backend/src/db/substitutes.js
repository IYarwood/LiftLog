// Plan substitutes on a live workout (session_exercises.plan_substitutes /
// substituted_for, migrations/2027-01-01-plan-substitutes.sql). Pure: the swap
// route (routes/sessions/exercises.js) reads the rows and writes the result.
const { isCardio } = require('../validation/tracking');

// Swap of `from` (a session exercise row) to `name`, when `from` has a plan
// substitutes list: { sub (the list's entry for `name`, or null), list (for
// the rows' new exercise), substitutedFor }. null without a list.
// `normalSets`: from's normal set rows (in order), for the current targets.
//
// After the first swap the list holds EVERY option of the plan row, in one
// fixed order: the planned exercise first, then the plan's substitutes as
// planned. Each swap only refreshes the entry of the exercise being left
// (its targets from its rows), so the order never changes, swap back
// included. The API leaves each exercise's own entry out (db/hydrate.js).
// An entry with no reps / time of its own (a substitute of the planned
// exercise's kind: it takes the planned reps / time, validation/plan.js)
// gets the planned exercise's values written in, so it still has them when
// the swap comes from a substitute of the other kind (whose rows' reps /
// times are cleared on the way: routes/sessions/exercises.js).
const MAX_SESSION_SUBS = 4; // the plan's 3 + the original (migration CHECK)
function planSwap(from, name, normalSets) {
  const listed = Array.isArray(from.plan_substitutes) ? from.plan_substitutes.filter((x) => x && x.name) : null;
  if (!listed) return null;
  const k = (n) => String(n).toLowerCase();
  // The exercise being left, as an entry: its targets from its first unsaved
  // row (cardio: the intervals carry over, no targets).
  const row = normalSets.find((r) => !r.saved_at);
  const back = { name: from.name };
  if (row && !isCardio(from.tracks)) {
    if (row.target_reps != null) back.reps = row.target_reps;
    if (row.target_duration != null) back.duration = row.target_duration;
    if (row.target_weight != null) back.weight = Number(row.target_weight);
  }
  const at = listed.findIndex((x) => k(x.name) === k(from.name));
  let all;
  if (at >= 0)
    all = listed.map((x, i) => (i === at ? back : x)); // refresh its entry, in place
  else if (!from.substituted_for)
    all = [back, ...listed]; // the planned exercise: first
  else all = listed.slice(); // a free pick (not a plan option) isn't added
  const seen = new Set();
  all = all.filter((x) => !seen.has(k(x.name)) && seen.add(k(x.name)));
  // The planned exercise's reps / time into the entries with neither.
  const origName = from.substituted_for || from.name;
  const orig = all.find((x) => k(x.name) === k(origName));
  if (orig && (orig.reps != null || orig.duration != null)) {
    const inherit = {
      ...(orig.reps != null ? { reps: orig.reps } : {}),
      ...(orig.duration != null ? { duration: orig.duration } : {}),
    };
    all = all.map((x) => (x === orig || x.reps != null || x.duration != null ? x : { ...x, ...inherit }));
  }
  const sub = all.find((x) => k(x.name) === k(name)) || null;
  const substitutedFor = k(origName) === k(name) ? null : origName;
  return { sub, list: all.slice(0, MAX_SESSION_SUBS), substitutedFor };
}

module.exports = { planSwap, MAX_SESSION_SUBS };
