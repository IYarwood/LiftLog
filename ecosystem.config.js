module.exports = {
  apps: [
    {
      name: 'liftlog',
      script: './backend/src/index.js',
      cwd: '/var/work/LiftLog',
      // No env_file here: PM2 doesn't support that key, so it was a no-op.
      // backend/src/index.js loads backend/.env itself via dotenv.
      env: {
        NODE_ENV: 'production',
        PORT: 3001,
      },
      restart_delay: 3000,
      max_restarts: 10,
    },
  ],
};
