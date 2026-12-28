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
  {
    name: '004_drinks_and_stock',
    sql: [
      // Patty stock at the booth. NULL = not counted yet, so nothing shows
      // sold out until the first stock count.
      `ALTER TABLE pool ADD COLUMN stock INT NULL`,
      `ALTER TABLE pool ADD COLUMN stock_warn INT NOT NULL DEFAULT 20`,
      `CREATE TABLE drinks (
        id INT AUTO_INCREMENT PRIMARY KEY,
        brand VARCHAR(40) NOT NULL,
        flavour VARCHAR(60) NOT NULL,
        price_cents INT NOT NULL,
        stock INT NOT NULL DEFAULT 0,
        warn_at INT NOT NULL DEFAULT 6,
        on_sale TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY drinks_name (brand, flavour)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      // What each order bought, at the price it was sold for.
      `CREATE TABLE order_drinks (
        order_id CHAR(36) NOT NULL,
        drink_id INT NOT NULL,
        qty INT NOT NULL,
        price_cents INT NOT NULL,
        PRIMARY KEY (order_id, drink_id),
        INDEX (drink_id)
      ) ENGINE=InnoDB`,
      // Every stock change: received, counted, sold, handed over, refunded.
      `CREATE TABLE stock_log (
        id INT AUTO_INCREMENT PRIMARY KEY,
        at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        drink_id INT NULL,
        kind VARCHAR(12) NOT NULL,
        delta INT NOT NULL,
        after INT NOT NULL,
        note VARCHAR(200) NULL,
        actor_id INT NULL,
        testing TINYINT(1) NOT NULL DEFAULT 0,
        INDEX (at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      // The owner can let an admin or developer change menu & stock.
      `ALTER TABLE users ADD COLUMN can_menu TINYINT(1) NOT NULL DEFAULT 0`,
    ],
  },
  {
    name: '005_receipts_and_free_limits',
    sql: [
      // Every paid order gets a receipt number (shown as R-1001, R-1002...).
      `ALTER TABLE orders ADD COLUMN receipt_no INT NULL UNIQUE AFTER id`,
      // Cash: the email the customer gave for a receipt (optional).
      // Online: the email they typed on Stripe's page.
      `ALTER TABLE orders ADD COLUMN email VARCHAR(254) NULL`,
      `ALTER TABLE orders ADD COLUMN receipt_sent_at DATETIME NULL`,
      // Stripe's own receipt, so it can be looked up from ours.
      `ALTER TABLE orders ADD COLUMN stripe_receipt_no VARCHAR(40) NULL`,
      `ALTER TABLE orders ADD COLUMN stripe_receipt_url VARCHAR(500) NULL`,
      `ALTER TABLE orders ADD INDEX orders_stripe_receipt (stripe_receipt_no)`,
      // Number the orders already paid, oldest first.
      `SELECT @n := COALESCE(MAX(receipt_no), 1000) FROM orders`,
      `UPDATE orders SET receipt_no = (@n := @n + 1)
        WHERE receipt_no IS NULL AND paid_at IS NOT NULL ORDER BY paid_at, created_at`,
      // Free patties: who got it (one per email a day), which gifted
      // patty it came from, and who sent it when staff emailed the code.
      `ALTER TABLE vouchers ADD COLUMN email VARCHAR(254) NULL`,
      `ALTER TABLE vouchers ADD COLUMN gift_order_id CHAR(36) NULL`,
      `ALTER TABLE vouchers ADD COLUMN issued_by INT NULL`,
      `ALTER TABLE vouchers ADD INDEX vouchers_email (email, created_at)`,
      `ALTER TABLE vouchers ADD INDEX vouchers_gift (gift_order_id)`,
      // The per-phone limit is always on now, so its setting goes.
      `DELETE FROM settings WHERE name = 'perDeviceDaily'`,
    ],
  },
  {
    name: '006_help_video',
    sql: [
      // Which version of their how-to video someone has started watching,
      // so the "new" tag only shows until they press play.
      `ALTER TABLE users ADD COLUMN help_video_seen VARCHAR(20) NULL`,
    ],
  },
  {
    name: '007_scan_to_pay',
    sql: [
      // Card sales at the booth: the customer scans a QR on the register and
      // pays on their own phone. hold_until keeps the patties and drinks for
      // that sale aside while the QR is up; checkout_url is the Stripe page
      // the QR points to.
      `ALTER TABLE orders MODIFY channel ENUM('online','cash','booth') NOT NULL`,
      `ALTER TABLE orders ADD COLUMN hold_until DATETIME NULL`,
      `ALTER TABLE orders ADD COLUMN checkout_url TEXT NULL`,
      `ALTER TABLE orders ADD INDEX orders_hold (channel, status, hold_until)`,
    ],
  },
  {
    name: '008_tap_to_pay',
    sql: [
      // Tap to pay: the cashier takes the card in Stripe's own phone app,
      // and Patty Pay matches the payment to the sale (by the receipt
      // number typed in the note, or by the amount). tap_match says how.
      `ALTER TABLE orders MODIFY channel ENUM('online','cash','booth','tap') NOT NULL`,
      `ALTER TABLE orders ADD COLUMN tap_match VARCHAR(10) NULL`,
      // Tap payments Stripe reported that didn't match a sale on their own,
      // for the owner or an admin to link or set aside.
      `CREATE TABLE tap_payments (
        payment_intent VARCHAR(255) PRIMARY KEY,
        amount_cents INT NOT NULL,
        currency CHAR(3) NOT NULL,
        note VARCHAR(255) NULL,
        card VARCHAR(60) NULL,
        paid_at DATETIME NOT NULL,
        status ENUM('open','linked','ignored') NOT NULL DEFAULT 'open',
        order_id CHAR(36) NULL,
        decided_by INT NULL,
        decided_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX (status, paid_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    name: '009_costs_and_events',
    sql: [
      // What stock cost. Each item keeps the average cost of one, from what
      // was paid on each delivery (tax and delivery included); a new
      // delivery blends in with what's left. NULL = no cost typed yet.
      `ALTER TABLE pool ADD COLUMN cost_each DECIMAL(12,4) NULL`,
      `ALTER TABLE drinks ADD COLUMN cost_each DECIMAL(12,4) NULL`,
      // The change in stock value of each stock change, in cents: what was
      // paid for a delivery (+), the cost of what went out or was lost (-).
      `ALTER TABLE stock_log ADD COLUMN cost DECIMAL(14,4) NULL`,
      `ALTER TABLE stock_log ADD INDEX (kind, at)`,
      // Stripe's real fee on each card sale, read from its balance
      // transaction. fee_tries stops asking after a few misses.
      `ALTER TABLE orders ADD COLUMN fee_cents INT NULL`,
      `ALTER TABLE orders ADD COLUMN fee_tries TINYINT NOT NULL DEFAULT 0`,
      // Markets, festivals, pop-ups: their days are added up together.
      `CREATE TABLE events (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(60) NOT NULL,
        first_day DATE NOT NULL,
        last_day DATE NOT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      // Costs besides stock, for break even. how: once (on_date), day,
      // week, month (from starts_on, spread over their days), event (spread
      // evenly over the event's days), eventday (on each of its days).
      `CREATE TABLE costs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        label VARCHAR(60) NOT NULL,
        amount_cents INT NOT NULL,
        how VARCHAR(10) NOT NULL,
        on_date DATE NULL,
        starts_on DATE NULL,
        event_id INT NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX (event_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
  {
    name: '010_offers',
    sql: [
      // Deals that apply by themselves when a sale qualifies. kind 'drinks':
      // buy patties, get free_qty free drinks chosen from offer_drinks.
      // kind 'price': buy patties for price_cents (e.g. 2 for $8.50).
      // Only patties the customer takes count, never patties for the pool.
      // repeat_each: once per sale (0) or for every N patties (1).
      // when_kind: always, dates (from_day to to_day) or event (event_id).
      `CREATE TABLE offers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(60) NOT NULL,
        kind VARCHAR(10) NOT NULL,
        patties INT NOT NULL,
        free_qty INT NULL,
        price_cents INT NULL,
        repeat_each TINYINT NOT NULL DEFAULT 0,
        when_kind VARCHAR(10) NOT NULL DEFAULT 'always',
        from_day DATE NULL,
        to_day DATE NULL,
        event_id INT NULL,
        at_register TINYINT NOT NULL DEFAULT 1,
        online TINYINT NOT NULL DEFAULT 1,
        active TINYINT NOT NULL DEFAULT 1,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE offer_drinks (
        offer_id INT NOT NULL,
        drink_id INT NOT NULL,
        PRIMARY KEY (offer_id, drink_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      // The offer a sale got (one at most), what it took off, and for a
      // patty price, how many bundles. The offer's name is kept as it was.
      `ALTER TABLE orders ADD COLUMN offer_id INT NULL`,
      `ALTER TABLE orders ADD COLUMN offer_name VARCHAR(60) NULL`,
      `ALTER TABLE orders ADD COLUMN offer_kind VARCHAR(10) NULL`,
      `ALTER TABLE orders ADD COLUMN offer_patties INT NULL`,
      `ALTER TABLE orders ADD COLUMN offer_price_cents INT NULL`,
      `ALTER TABLE orders ADD COLUMN offer_times INT NULL`,
      `ALTER TABLE orders ADD COLUMN discount_cents INT NOT NULL DEFAULT 0`,
      // How many of a drink line were free with the offer.
      `ALTER TABLE order_drinks ADD COLUMN free_qty INT NOT NULL DEFAULT 0`,
    ],
  },
  {
    name: '011_cash_received',
    sql: [
      // What the customer handed over for a cash sale (optional), so the
      // receipt shows the change given.
      `ALTER TABLE orders ADD COLUMN cash_cents INT NULL`,
    ],
  },
  {
    name: '012_tap_confirm',
    sql: [
      // A tap payment confirmed on its sale with a different amount: the
      // sale's total becomes what Stripe took, and this keeps the
      // difference (paid less: negative), why, and who confirmed it.
      `ALTER TABLE orders ADD COLUMN tap_diff_cents INT NULL`,
      `ALTER TABLE orders ADD COLUMN tap_diff_note VARCHAR(160) NULL`,
      `ALTER TABLE orders ADD COLUMN tap_confirmed_by INT NULL`,
      `ALTER TABLE orders ADD COLUMN tap_confirmed_at DATETIME NULL`,
      // Stripe's receipt number, shown on "tap payments to check".
      `ALTER TABLE tap_payments ADD COLUMN stripe_receipt_no VARCHAR(40) NULL`,
    ],
  },
  {
    name: '013_split',
    sql: [
      // Split purchase: the part paid in cash. The rest (amount_cents less
      // this) is the card part, paid by tap or scan to pay.
      `ALTER TABLE orders ADD COLUMN split_cash_cents INT NULL`,
    ],
  },
  {
    name: '014_case_offers',
    sql: [
      // Case deals: each drink's case size, each offer's case price per
      // drink, and on a sale, how many whole cases got the case price.
      `ALTER TABLE drinks ADD COLUMN case_size INT NULL`,
      `ALTER TABLE offer_drinks ADD COLUMN case_price_cents INT NULL`,
      `ALTER TABLE order_drinks ADD COLUMN case_qty INT NOT NULL DEFAULT 0`,
      `ALTER TABLE order_drinks ADD COLUMN case_size INT NULL`,
      `ALTER TABLE order_drinks ADD COLUMN case_price_cents INT NULL`,
    ],
  },
  {
    name: '015_offer_new_tag',
    sql: [
      // Show a green "new" tag next to the offer in today's offers.
      `ALTER TABLE offers ADD COLUMN show_new TINYINT NOT NULL DEFAULT 0`,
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
