// Plan substitutes on a live workout (session_exercises.plan_substitutes /
// substituted_for, migrations/2027-01-01-plan-substitutes.sql). Pure: the swap
// route (routes/sessions/exercises.js) reads the rows and writes the result.
const { isCardio } = require('../validation/tracking');

// Swap of `from` (a session exercise row) to `name`, when `from` has a plan
// substitutes list: { sub (the list's entry for `name`, or null), list (for
// the rows' new exercise), substitutedFor }. null without a list.
// `normalSets`: from's normal set rows (in order), for the original's targets.
const MAX_SESSION_SUBS = 4; // the plan's 3 + the original (migration CHECK)
function planSwap(from, name, normalSets) {
  const listed = Array.isArray(from.plan_substitutes) ? from.plan_substitutes : null;
  if (!listed) return null;
  const k = (n) => String(n).toLowerCase();
  const sub = listed.find((x) => x && k(x.name) === k(name)) || null;
  // The original, as a substitute for the new one: its targets from its first
  // unsaved row (cardio: the intervals carry over, no targets).
  const row = normalSets.find((r) => !r.saved_at);
  const back = { name: from.name };
  if (row && !isCardio(from.tracks)) {
    if (row.target_reps != null) back.reps = row.target_reps;
    if (row.target_duration != null) back.duration = row.target_duration;
    if (row.target_weight != null) back.weight = Number(row.target_weight);
  }
  const list = [back, ...listed.filter((x) => x && k(x.name) !== k(name) && k(x.name) !== k(from.name))].slice(
    0,
    MAX_SESSION_SUBS,
  );
  const substitutedFor =
    from.substituted_for && k(from.substituted_for) === k(name) ? null : from.substituted_for || from.name;
  return { sub, list, substitutedFor };
}

module.exports = { planSwap, MAX_SESSION_SUBS };
