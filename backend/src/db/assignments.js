// Plans assigned to people (plan_assignments, migrations/2027-01-02-plan-assignments.sql).
// The owner assigns a plan or routine; each assignee sees it in their own
// plans ("from @owner"), read-only: they can start it (a copy, like a
// friend's start), copy it to their own plans, or remove it from their list.
// A plan with at least one assignee leaves the all-friends feed.
//
// Reuse (FEY Fitness coach -> client): owner = coach, assignee = client, the
// row's status (started / done) = compliance. The ONLY LiftLog-specific part
// is who may be assigned: assignableUsers / assignableIds below (accepted
// friends). FEY swaps those two for its coach_clients relation; the routes,
// table and statuses stay the same.
const pool = require('./pool');

// ── Who may be assigned (the picker source) ──────────────────────────────────
// `ownerId`'s accepted friends: [{ id, username }] by username.
async function assignableUsers(ownerId, client = pool) {
  const r = await client.query(
    `SELECT u.id, u.username FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END
      WHERE f.status = 'accepted' AND (f.requester_id = $1 OR f.addressee_id = $1)
      ORDER BY u.username`,
    [ownerId],
  );
  return r.rows;
}
// Of `userIds`, the ones `ownerId` may assign, as a Set. Locks the friendship
// rows (FOR SHARE) so an unfriend waits for this transaction and then removes
// what it added (routes/friends.js); call inside the assigning transaction.
async function assignableIds(client, ownerId, userIds) {
  if (!userIds.length) return new Set();
  const r = await client.query(
    `SELECT CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END AS id
       FROM friendships f
      WHERE f.status = 'accepted'
        AND ((f.requester_id = $1 AND f.addressee_id = ANY($2)) OR (f.addressee_id = $1 AND f.requester_id = ANY($2)))
      FOR SHARE`,
    [ownerId, userIds],
  );
  return new Set(r.rows.map((x) => x.id));
}

// ── Status ───────────────────────────────────────────────────────────────────
// Columns for `plan_assignments pa`: the assignee's status, from their workout
// (`ps`, LEFT JOIN sessions ps ON ps.id = pa.started_session_id):
// 'done' (finished; done_at), 'in_progress' (live), 'not_started'.
const STATUS_SQL = `CASE WHEN ps.id IS NOT NULL AND ps.finished_at IS NOT NULL AND pa.done_at IS NOT NULL THEN 'done'
                         WHEN ps.id IS NOT NULL AND ps.finished_at IS NULL THEN 'in_progress'
                         ELSE 'not_started' END AS status`;
const statusJson = (r) => ({
  username: r.username,
  status: r.status,
  ...(r.status === 'done' ? { doneAt: r.done_at } : {}),
  ...(r.hidden ? { removed: true } : {}), // the assignee removed it from their plans
});

// The assignees of plans `planIds`: Map planId -> [{ username, status, doneAt?, removed? }].
async function assigneesOf(planIds, client = pool) {
  const out = new Map();
  if (!planIds.length) return out;
  const r = await client.query(
    `SELECT pa.plan_id, u.username, pa.done_at, pa.hidden, ${STATUS_SQL}
       FROM plan_assignments pa
       JOIN users u ON u.id = pa.user_id
       LEFT JOIN sessions ps ON ps.id = pa.started_session_id
      WHERE pa.plan_id = ANY($1)
      ORDER BY pa.assigned_at ASC, u.username ASC`,
    [planIds],
  );
  for (const row of r.rows) {
    if (!out.has(row.plan_id)) out.set(row.plan_id, []);
    out.get(row.plan_id).push(statusJson(row));
  }
  return out;
}

// SQL: plan `p` has no assignees (it may be shown to all friends).
const UNASSIGNED_SQL = (a = 'p') => `NOT EXISTS (SELECT 1 FROM plan_assignments pa0 WHERE pa0.plan_id = ${a}.id)`;
// SQL: `$n` is an assignee of plan `p` who hasn't removed it.
const ASSIGNED_TO_SQL = (n, a = 'p') =>
  `EXISTS (SELECT 1 FROM plan_assignments pa1 WHERE pa1.plan_id = ${a}.id AND pa1.user_id = $${n} AND NOT pa1.hidden)`;

module.exports = {
  assignableUsers,
  assignableIds,
  assigneesOf,
  STATUS_SQL,
  statusJson,
  UNASSIGNED_SQL,
  ASSIGNED_TO_SQL,
};
