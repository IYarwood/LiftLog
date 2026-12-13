// Drop sets (migrations/2026-12-12-drop-sets.sql): a drop is a row in `sets`
// with parent_set_id = the set it was done straight after (same exercise) and
// drop_index = its order under that set (1, 2, 3).
//
// The API nests drops under their set: set.drops = [{ ...set fields,
// dropIndex }] (only present when the set has drops). So everything that
// walks `exercise.sets` (set numbers, "next set", superset rounds, set counts,
// PR / max / avg / best weight) sees normal sets only, exactly as before.
// Volume ("lb lifted") adds the drops in (frontend/js/shareCard.js).
//
// Only exercises that log a weight have drops: reps + lb and time + lb.

const DROP_TRACKS = ['reps_weight', 'time_weight'];
const MAX_DROPS = 3;   // per set; enforced by POST .../sets (and plans)

// tracks: the stored value (NULL = reps + lb).
const canDrop = (tracks) => DROP_TRACKS.includes(tracks || 'reps_weight');

// Rows of `sets` (any order of drops vs sets; sets in display order) ->
// top-level sets with their drops nested. `toJson(row)` makes one set's JSON.
// A drop whose parent isn't in `rows` is left out (can't happen: same query).
function nestSets(rows, toJson) {
  const out = [];
  const byId = new Map();
  for (const r of rows) {
    if (r.parent_set_id) continue;
    const j = toJson(r);
    byId.set(r.id, j);
    out.push(j);
  }
  const drops = rows.filter(r => r.parent_set_id).sort((a, b) => a.drop_index - b.drop_index);
  for (const d of drops) {
    const p = byId.get(d.parent_set_id);
    if (!p) continue;
    (p.drops || (p.drops = [])).push({ ...toJson(d), dropIndex: d.drop_index });
  }
  return out;
}

// SQL fragment: "this set row `st` is a normal set, not a drop".
const NOT_DROP_SQL = (alias = 'st') => `${alias}.parent_set_id IS NULL`;

module.exports = { DROP_TRACKS, MAX_DROPS, canDrop, nestSets, NOT_DROP_SQL };
