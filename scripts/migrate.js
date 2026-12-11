// Creates or updates the database tables. The app also does this by itself
// when it starts, so you only need this to check the database connection.
//   npm run migrate
const { migrate } = require('../src/migrations');
const { pool } = require('../src/db');

migrate()
  .then(() => console.log('database is up to date'))
  .catch((err) => {
    console.error('failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
