require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const { TIMEZONE, checkTimezone } = require('./leaderboard/points');

// Fail fast on a bad LEADERBOARD_TZ: otherwise the server starts fine and
// every weekly/monthly leaderboard request is a 500.
try {
  checkTimezone(TIMEZONE);
} catch (err) {
  console.error(`LiftLog API not started: ${err.message}`);
  process.exit(1);
}

const app = require('./app');

const PORT = process.env.PORT || 3001;
// Loopback only by default, so the API is not reachable directly over plain
// HTTP from the internet. Caddy proxies to `localhost:<port>` (it tries ::1,
// then falls back to 127.0.0.1). Set LISTEN_HOST to override; HOST is not
// used because shells and tools often set it to the machine's hostname.
const LISTEN_HOST = process.env.LISTEN_HOST || '127.0.0.1';

app.listen(PORT, LISTEN_HOST, () => {
  console.log(`LiftLog API running on port ${PORT} (host ${LISTEN_HOST})`);
});
