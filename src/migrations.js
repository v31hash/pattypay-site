// Database schema. Runs automatically when the app starts (and with
// `npm run migrate`). Each step runs once; add new steps at the end.
const { pool } = require('./db');

const STEPS = [
  {
    name: '001_init',
    sql: [
      `CREATE TABLE users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        role ENUM('owner','admin','cashier') NOT NULL,
        name VARCHAR(60) NOT NULL,
        username VARCHAR(60) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        active TINYINT(1) NOT NULL DEFAULT 1,
        failed_logins INT NOT NULL DEFAULT 0,
        locked_until DATETIME NULL,
        last_login_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE sessions (
        id CHAR(64) PRIMARY KEY,
        user_id INT NOT NULL,
        created_at DATETIME NOT NULL,
        last_seen DATETIME NOT NULL,
        expires_at DATETIME NOT NULL,
        idle_seconds INT NOT NULL,
        INDEX (user_id),
        CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB`,
      `CREATE TABLE settings (
        name VARCHAR(40) PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_by INT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE pool (
        id TINYINT PRIMARY KEY,
        patties INT NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB`,
      `INSERT IGNORE INTO pool (id, patties) VALUES (1, 0)`,
      `CREATE TABLE orders (
        id CHAR(36) PRIMARY KEY,
        channel ENUM('online','cash') NOT NULL,
        status ENUM('pending','paid','failed','expired','refunded') NOT NULL,
        self_qty INT NOT NULL DEFAULT 0,
        gift_qty INT NOT NULL DEFAULT 0,
        price_cents INT NOT NULL,
        amount_cents INT NOT NULL,
        stripe_session_id VARCHAR(255) NULL UNIQUE,
        stripe_payment_intent VARCHAR(255) NULL,
        recorded_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        paid_at DATETIME NULL,
        refunded_at DATETIME NULL,
        INDEX (stripe_payment_intent),
        INDEX (paid_at)
      ) ENGINE=InnoDB`,
      `CREATE TABLE vouchers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        code VARCHAR(8) NOT NULL,
        kind ENUM('free','pickup') NOT NULL,
        qty INT NOT NULL DEFAULT 1,
        order_id CHAR(36) NULL,
        status ENUM('pending','redeemed','expired','cancelled') NOT NULL,
        device_hash VARCHAR(64) NULL,
        ip_hash VARCHAR(64) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL,
        closed_at DATETIME NULL,
        redeemed_by INT NULL,
        live_code VARCHAR(8) GENERATED ALWAYS AS (IF(status = 'pending', code, NULL)) STORED,
        UNIQUE KEY vouchers_live_code (live_code),
        INDEX (status, expires_at),
        INDEX (device_hash, created_at),
        INDEX (order_id)
      ) ENGINE=InnoDB`,
      `CREATE TABLE ledger (
        id INT AUTO_INCREMENT PRIMARY KEY,
        at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        type VARCHAR(20) NOT NULL,
        patties_delta INT NOT NULL DEFAULT 0,
        cents INT NOT NULL DEFAULT 0,
        order_id CHAR(36) NULL,
        voucher_id INT NULL,
        actor_id INT NULL,
        note VARCHAR(255) NULL,
        INDEX (at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE stripe_events (
        id VARCHAR(255) PRIMARY KEY,
        type VARCHAR(80) NOT NULL,
        received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB`,
      `CREATE TABLE rate_limits (
        k VARCHAR(120) PRIMARY KEY,
        hits INT NOT NULL,
        reset_at DATETIME NOT NULL
      ) ENGINE=InnoDB`,
    ],
  },
  {
    name: '002_accounts',
    sql: [
      // Names split into first and last, a required email for new
      // accounts, the developer role, and "change password at first sign-in".
      `ALTER TABLE users MODIFY role ENUM('owner','admin','cashier','developer') NOT NULL`,
      `ALTER TABLE users ADD COLUMN first_name VARCHAR(40) NOT NULL DEFAULT '' AFTER role`,
      `ALTER TABLE users ADD COLUMN last_name VARCHAR(40) NOT NULL DEFAULT '' AFTER first_name`,
      `ALTER TABLE users ADD COLUMN email VARCHAR(190) NULL AFTER username`,
      `ALTER TABLE users ADD UNIQUE KEY users_email (email)`,
      `ALTER TABLE users ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0 AFTER password_hash`,
      // "Beder Berhan" -> first "Beder", last "Berhan".
      `UPDATE users SET first_name = LEFT(SUBSTRING_INDEX(TRIM(name), ' ', 1), 40),
                        last_name = LEFT(TRIM(SUBSTRING(TRIM(name), CHAR_LENGTH(SUBSTRING_INDEX(TRIM(name), ' ', 1)) + 1)), 40)
        WHERE first_name = ''`,
      `ALTER TABLE users DROP COLUMN name`,
      `CREATE TABLE invites (
        id INT AUTO_INCREMENT PRIMARY KEY,
        token_hash CHAR(64) NOT NULL UNIQUE,
        email VARCHAR(190) NOT NULL,
        role ENUM('owner','admin','cashier','developer') NOT NULL,
        invited_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL,
        used_at DATETIME NULL,
        cancelled_at DATETIME NULL,
        user_id INT NULL,
        INDEX (email)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE password_resets (
        id INT AUTO_INCREMENT PRIMARY KEY,
        token_hash CHAR(64) NOT NULL UNIQUE,
        user_id INT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL,
        used_at DATETIME NULL,
        INDEX (user_id),
        CONSTRAINT fk_resets_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB`,
      `CREATE TABLE error_log (
        id INT AUTO_INCREMENT PRIMARY KEY,
        at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        method VARCHAR(10) NULL,
        path VARCHAR(255) NULL,
        message VARCHAR(500) NOT NULL,
        INDEX (at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    name: '003_delete_accounts',
    sql: [
      // A deleted account keeps its row, so past sales and activity still
      // show the person's name. It can never sign in again.
      `ALTER TABLE users ADD COLUMN deleted_at DATETIME NULL AFTER active`,
    ],
  },
];

async function migrate(log = console.log) {
  const conn = await pool.getConnection();
  try {
    // Only one app process migrates at a time.
    const [[lock]] = await conn.query("SELECT GET_LOCK('pattypay_migrate', 30) AS ok");
    if (!lock.ok) throw new Error('Could not get the migration lock');
    await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(100) PRIMARY KEY,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    const [done] = await conn.query('SELECT name FROM schema_migrations');
    const applied = new Set(done.map((r) => r.name));
    for (const step of STEPS) {
      if (applied.has(step.name)) continue;
      // MySQL commits table changes immediately, so each statement is
      // written to be safe if a step has to be re-run after a failure.
      for (const sql of step.sql) {
        try {
          await conn.query(sql);
        } catch (err) {
          // Already done by an earlier, interrupted run of this step.
          const done = ['ER_TABLE_EXISTS_ERROR', 'ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME', 'ER_CANT_DROP_FIELD_OR_KEY', 'ER_BAD_FIELD_ERROR'];
          if (!done.includes(err.code)) throw new Error(`${step.name}: ${err.message}`);
        }
      }
      await conn.query('INSERT INTO schema_migrations (name) VALUES (?)', [step.name]);
      log(`database: applied ${step.name}`);
    }
  } finally {
    await conn.query("SELECT RELEASE_LOCK('pattypay_migrate')").catch(() => {});
    conn.release();
  }
}

module.exports = { migrate };
