const router = require('express').Router();
const pool = require('../db/pool');
const { parsePage, pageResponse, CURSOR_TS } = require('../db/paging');
const { upcomingPlansOf } = require('../db/plans');

const FEED_PLAN_DAYS = 7; // "planned" strip: friends' plans for today + the next 6 days

// GET /api/feed?before=&limit= — FINISHED sessions of all accepted friends,
// newest first, each tagged with the friend's username. Keyset-paginated.
router.get('/', async (req, res) => {
  const page = parsePage(req.query);
  if (page.error) return res.status(400).json({ error: page.error });
  try {
    const params = [req.userId, page.limit + 1];
    let cursorSql = '';
    if (page.before) {
      params.push(page.before.ts, page.before.id);
      cursorSql = 'AND (s.finished_at, s.id) < ($3::timestamptz, $4)';
    }
    const r = await pool.query(
      `SELECT s.*, u.username, ${CURSOR_TS} AS cursor_ts
         FROM friendships f
         JOIN users u ON u.id = CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END
         JOIN sessions s ON s.user_id = u.id
        WHERE f.status = 'accepted'
          AND (f.requester_id = $1 OR f.addressee_id = $1)
          AND s.finished_at IS NOT NULL ${cursorSql}
        ORDER BY s.finished_at DESC, s.id DESC
        LIMIT $2`,
      params,
    );
    res.json(await pageResponse(r.rows, page.limit, { friend: true }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch feed' });
  }
});

// GET /api/feed/planned — accepted friends' upcoming one-off plans for the
// next FEED_PLAN_DAYS days, soonest first, each with the friend's username.
// Only plans: routines are private templates. Never the caller's own plans.
router.get('/planned', async (req, res) => {
  try {
    const f = await pool.query(
      `SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS id
         FROM friendships
        WHERE status = 'accepted' AND (requester_id = $1 OR addressee_id = $1)`,
      [req.userId],
    );
    res.json({
      items: await upcomingPlansOf(
        f.rows.map((r) => r.id),
        { viewerId: req.userId, days: FEED_PLAN_DAYS },
      ),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch planned workouts' });
  }
});

module.exports = router;
