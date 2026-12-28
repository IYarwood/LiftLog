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
// Loopback only by default: Caddy proxies to 127.0.0.1, and the API must not
// be reachable directly over plain HTTP from the internet. Set HOST to
// override (e.g. 0.0.0.0) only if something else needs direct access.
const HOST = process.env.HOST || '127.0.0.1';

app.listen(PORT, HOST, () => {
  console.log(`LiftLog API running on port ${PORT} (host ${HOST})`);
});
