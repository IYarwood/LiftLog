const crypto = require('node:crypto');

// Supersets: exercises of one workout that share session_exercises.superset_id
// are done back to back. The rules every write keeps:
//   - a group is contiguous by position (its order inside the group is the
//     exercises' position);
//   - a group has at least 2 exercises (one left alone goes back to NULL).
// Sets are never touched: a superset is only a label on its exercises.

const newGroupId = () => '_' + crypto.randomBytes(12).toString('base64url');

// A client-made group id: same shape as its uid() ('_' + letters/digits).
const GROUP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Pure: rows (in position order) of { id, superset_id } -> Map(id -> wanted
// superset_id) for the rows that must change. A run of the same id that is
// a single exercise is cleared; a group id seen again in a later, separate
// run gets a new id there (so two groups never share an id).
function supersetFixes(rows, makeId = newGroupId) {
  const fixes = new Map();
  const used = new Set();
  let i = 0;
  while (i < rows.length) {
    const gid = rows[i].superset_id;
    if (gid == null) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].superset_id === gid) j++;
    const run = rows.slice(i, j + 1);
    let want = gid;
    if (run.length < 2) want = null;
    else if (used.has(gid)) want = makeId();
    if (want !== null) used.add(want);
    for (const r of run) if (r.superset_id !== want) fixes.set(r.id, want);
    i = j + 1;
  }
  return fixes;
}

// Re-establish the rules above for one session after a structural change
// (exercise removed, swapped, merged, pruned at finish). `db` is a pool or a
// transaction client; the caller holds the session row lock when it matters.
async function normalizeSupersets(db, sessionId) {
  const r = await db.query(
    `SELECT id, superset_id FROM session_exercises WHERE session_id = $1
      ORDER BY position ASC, created_at ASC, id ASC`,
    [sessionId],
  );
  const fixes = supersetFixes(r.rows);
  for (const [id, gid] of fixes) {
    // Not in a superset any more: a round offset means nothing.
    await db.query(
      `UPDATE session_exercises SET superset_id = $1, round_offset = CASE WHEN $1::text IS NULL THEN NULL ELSE round_offset END
        WHERE id = $2 AND session_id = $3`,
      [gid, id, sessionId],
    );
  }
  return fixes.size;
}

// Positions 0..n-1 in the current order (old data can hold ties, e.g. two
// exercises at position 0). Call before inserting "right after" something.
async function renumberPositions(db, sessionId) {
  await db.query(
    `UPDATE session_exercises se SET position = o.rn - 1
       FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC, id ASC) AS rn
               FROM session_exercises WHERE session_id = $1) o
      WHERE se.id = o.id AND se.position IS DISTINCT FROM o.rn - 1`,
    [sessionId],
  );
}

// Validate PUT /order's `supersets` ({ exId: groupId } for linked exercises;
// an exercise not in it is not linked) against the new order `ids`.
// Returns { map } (exId -> groupId|null for every id) or { error }.
function parseSupersetMap(raw, ids) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'supersets must be an object of exercise id -> group id' };
  }
  const idSet = new Set(ids);
  const map = new Map(ids.map((id) => [id, null]));
  for (const [exId, gid] of Object.entries(raw)) {
    if (!idSet.has(exId))
      return { error: 'supersets names an exercise that is not in the list', code: 'order_mismatch' };
    if (gid === null) continue;
    if (typeof gid !== 'string' || !GROUP_ID_RE.test(gid)) return { error: 'bad superset group id' };
    map.set(exId, gid);
  }
  // Each group must be one contiguous run in the new order.
  const closed = new Set();
  let prev = null;
  for (const id of ids) {
    const g = map.get(id);
    if (g !== prev) {
      if (prev !== null) closed.add(prev);
      if (g !== null && closed.has(g))
        return { error: 'a superset must be exercises next to each other', code: 'superset_split' };
    }
    prev = g;
  }
  // A "group" of one is just a normal exercise.
  const count = new Map();
  for (const g of map.values()) if (g !== null) count.set(g, (count.get(g) || 0) + 1);
  for (const [id, g] of map) if (g !== null && count.get(g) < 2) map.set(id, null);
  return { map };
}

module.exports = { supersetFixes, normalizeSupersets, renumberPositions, parseSupersetMap, newGroupId, GROUP_ID_RE };
