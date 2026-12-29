const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Fail a checkout that waits this long (the route answers its normal 500)
  // instead of waiting forever: a pool exhausted by a bug or a burst must not
  // hang every request until a restart.
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL client error', err);
});

module.exports = pool;
