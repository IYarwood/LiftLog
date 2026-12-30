// Sessions themselves: list, read, start, delete / discard.
const pool = require('../../db/pool');
const { withTransaction } = require('../../db/transaction');
const { EDIT_WINDOW_DAYS } = require('../../db/editWindow');
const {
  NOT_FOUND,
  EDIT_WINDOW_CLOSED,
  ALREADY_FINISHED,
  EDIT_STATE_SQL,
  hydrateSession,
  fetchSession,
  hasLoggedSet,
} = require('./shared');

// GET /api/sessions — list this user's completed sessions
async function listSessions(req, res) {
  try {
    const sessRes = await pool.query(
      'SELECT * FROM sessions WHERE finished_at IS NOT NULL AND user_id = $1 ORDER BY started_at DESC',
      [req.userId],
    );
    const sessions = await Promise.all(sessRes.rows.map((s) => hydrateSession(s)));
    res.json(sessions);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch sessions' });
  }
}

// GET /api/sessions/active — this user's in-progress session (if any)
async function getActiveSession(req, res) {
  try {
    const result = await pool.query(
      'SELECT * FROM sessions WHERE finished_at IS NULL AND user_id = $1 ORDER BY started_at DESC LIMIT 1',
      [req.userId],
    );
    if (!result.rows.length) return res.json(null);
    const session = await fetchSession(result.rows[0].id, req.userId);
    res.json(session);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch active session' });
  }
}

// GET /api/sessions/:id — single session, owned by this user (404 otherwise)
async function getSession(req, res) {
  try {
    const session = await fetchSession(req.params.id, req.userId);
    if (!session) return res.status(404).json(NOT_FOUND);
    res.json(session);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch session' });
  }
}

// POST /api/sessions — start a new session for this user
// body: { id: string, startedAt: string }
// One workout at a time, same rule as POST /api/plans/:id/start: 409
// { error, activeId } if one is already in progress (also what a retried
// start gets, with its own id). The user row is locked (FOR NO KEY UPDATE)
// so two concurrent starts can't both get in.
async function createSession(req, res) {
  const { id, startedAt } = req.body;
  if (!id || !startedAt) return res.status(400).json({ error: 'id and startedAt required' });
  try {
    const created = await withTransaction(async (client, { rollback }) => {
      await client.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [req.userId]);
      const act = await client.query(
        'SELECT id FROM sessions WHERE user_id = $1 AND finished_at IS NULL ORDER BY started_at DESC LIMIT 1',
        [req.userId],
      );
      if (act.rows.length) {
        await rollback();
        return res.status(409).json({ error: 'a workout is already in progress', activeId: act.rows[0].id });
      }
      await client.query('INSERT INTO sessions (id, started_at, user_id) VALUES ($1, $2, $3)', [
        id,
        startedAt,
        req.userId,
      ]);
      return true;
    });
    if (created) res.json({ ok: true, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create session' });
  }
}

// DELETE /api/sessions/:id — delete one of this user's workouts (with its
// exercises and sets). A finished workout only within its edit window.
// ?discard=1     — throw away a LIVE workout: 409 { code: 'already_finished' }
//                  if it was finished meanwhile (e.g. on another device).
// ?discard=empty — same, and only if nothing is logged in it (no set with
//                  reps > 0, weight > 0 or a time > 0): else 409 { code: 'has_sets' }.
// Either way a one-off plan it was started from comes back (plans FK ON
// DELETE SET NULL); the response says so with planRestored.
async function deleteSession(req, res) {
  if (req.query.discard !== undefined) return discardSession(req, res);
  try {
    const r = await pool.query(`SELECT ${EDIT_STATE_SQL(3)} FROM sessions s WHERE s.id = $1 AND s.user_id = $2`, [
      req.params.id,
      req.userId,
      EDIT_WINDOW_DAYS,
    ]);
    if (!r.rows.length) return res.status(404).json(NOT_FOUND);
    if (r.rows[0].closed) return res.status(403).json(EDIT_WINDOW_CLOSED);
    await pool.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete workout' });
  }
}

async function discardSession(req, res) {
  const mode = req.query.discard;
  if (mode !== '1' && mode !== 'empty') return res.status(400).json({ error: "discard must be '1' or 'empty'" });
  try {
    const discarded = await withTransaction(async (client, { rollback }) => {
      const s = await client.query('SELECT finished_at FROM sessions WHERE id = $1 AND user_id = $2 FOR UPDATE', [
        req.params.id,
        req.userId,
      ]);
      const fail = async (status, body) => {
        await rollback();
        res.status(status).json(body);
      };
      if (!s.rows.length) return fail(404, NOT_FOUND);
      if (s.rows[0].finished_at) return fail(409, ALREADY_FINISHED);
      if (mode === 'empty' && (await hasLoggedSet(client, req.params.id))) {
        return fail(409, { error: 'this workout has logged sets', code: 'has_sets' });
      }
      // Only the caller's own plan can point at their workout (a friend's plan
      // started as a copy never does), but scope it anyway.
      const plan = await client.query('SELECT 1 FROM plans WHERE started_session_id = $1 AND user_id = $2', [
        req.params.id,
        req.userId,
      ]);
      await client.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
      return { planRestored: plan.rows.length > 0 };
    });
    if (discarded) res.json({ ok: true, ...discarded });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to discard workout' });
  }
}

module.exports = { listSessions, getActiveSession, getSession, createSession, deleteSession };
