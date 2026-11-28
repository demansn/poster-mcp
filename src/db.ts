import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type DB = Database.Database;

/**
 * Schema of the local mirror. The comments are part of the contract: the `schema` tool returns this
 * text verbatim so that an LLM can write correct SQL for the `query` tool.
 */
export const SCHEMA_SQL = `
-- CONVENTIONS
--  * Money columns end with _cents: INTEGER minor units (kopecks). Divide by 100.0 for currency units.
--    The v_* views already expose plain currency units.
--  * *_ms columns are epoch milliseconds (UTC). close_date / close_hour / close_weekday are wall-clock
--    values in the ACCOUNT timezone (see meta.timezone). close_weekday: 1=Monday … 7=Sunday.
--  * Revenue = payed_sum_cents (money actually received: cash + card, after discounts).
--    sum_cents is the bill before discounts. Only status = 2 (closed) transactions are sales.

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS sync_state (
  entity TEXT PRIMARY KEY,           -- catalog, stock, transactions, writeoffs, supplies, clients, finance …
  last_ok_at TEXT,                   -- ISO UTC time of the last successful sync
  last_run_at TEXT,
  status TEXT,                       -- ok | running | error
  error TEXT,
  rows INTEGER DEFAULT 0,
  cursor TEXT                        -- entity-specific progress marker (JSON)
);

CREATE TABLE IF NOT EXISTS spots (spot_id INTEGER PRIMARY KEY, name TEXT, address TEXT);
CREATE TABLE IF NOT EXISTS storages (storage_id INTEGER PRIMARY KEY, name TEXT, deleted INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS employees (user_id INTEGER PRIMARY KEY, name TEXT, role_name TEXT, last_in TEXT);

CREATE TABLE IF NOT EXISTS categories (
  category_id INTEGER PRIMARY KEY, name TEXT, parent_id INTEGER, hidden INTEGER, level INTEGER, tag TEXT
);

-- Menu items. type: 1 = semi-finished, 2 = dish (tech card), 3 = product (resold as is).
CREATE TABLE IF NOT EXISTS products (
  product_id INTEGER PRIMARY KEY,
  name TEXT, category_id INTEGER, category_name TEXT,
  type INTEGER, weight_flag INTEGER,   -- weight_flag = 1: sold by weight (qty in kg)
  unit TEXT,
  cost_cents INTEGER,                  -- current food cost per unit from tech card / last supplies
  price_cents INTEGER,                 -- current price (lowest visible spot price; see product_prices)
  hidden INTEGER, ingredient_id INTEGER,
  removed INTEGER DEFAULT 0,           -- 1 = no longer returned by Poster (deleted from menu)
  raw TEXT                             -- original JSON
);
CREATE TABLE IF NOT EXISTS product_modifications (  -- variants of type-3 products
  product_id INTEGER, modification_id INTEGER, name TEXT, cost_cents INTEGER, price_cents INTEGER,
  PRIMARY KEY (product_id, modification_id)
);
CREATE TABLE IF NOT EXISTS product_prices (
  product_id INTEGER, modification_id INTEGER DEFAULT 0, spot_id INTEGER, price_cents INTEGER, visible INTEGER,
  PRIMARY KEY (product_id, modification_id, spot_id)
);
-- Tech card composition of dishes. structure_type: 1 = ingredient, 2 = semi-finished product.
CREATE TABLE IF NOT EXISTS product_ingredients (
  product_id INTEGER, structure_id INTEGER, ingredient_id INTEGER, ingredient_name TEXT,
  structure_type INTEGER, unit TEXT, brutto REAL, netto REAL, cost_cents INTEGER,
  PRIMARY KEY (product_id, structure_id)
);

CREATE TABLE IF NOT EXISTS ingredients (
  ingredient_id INTEGER PRIMARY KEY, name TEXT, category_id INTEGER,
  unit TEXT,                          -- kg | l | p (pieces)
  weight REAL, total_left REAL, limit_value REAL, type INTEGER, deleted INTEGER DEFAULT 0
);

-- Current stock per storage (snapshot of the last sync). item_type: 1 = ingredient, 2 = product/modifier.
CREATE TABLE IF NOT EXISTS stock (
  storage_id INTEGER, ingredient_id INTEGER, name TEXT, unit TEXT, item_type INTEGER,
  qty REAL,                           -- quantity left in this storage, in unit
  sum_cents INTEGER,                  -- value of that stock
  prime_cost_cents INTEGER,           -- cost per unit
  limit_value REAL,                   -- low stock threshold configured in Poster
  hidden INTEGER,
  PRIMARY KEY (storage_id, ingredient_id)
);
-- One row per ingredient per storage per day, written on every sync: stock history going forward.
CREATE TABLE IF NOT EXISTS stock_daily (
  date TEXT, storage_id INTEGER, ingredient_id INTEGER, qty REAL, sum_cents INTEGER,
  PRIMARY KEY (date, storage_id, ingredient_id)
);

-- Checks. status: 1 = open, 2 = closed, 3 = removed. pay_type: 0 = closed without payment, 1 = cash,
-- 2 = card, 3 = mixed. service_mode: 1 = dine-in, 2 = takeout, 3 = delivery.
CREATE TABLE IF NOT EXISTS transactions (
  transaction_id INTEGER PRIMARY KEY,
  status INTEGER,
  date_start_ms INTEGER, date_close_ms INTEGER,
  close_date TEXT, close_time TEXT, close_hour INTEGER, close_weekday INTEGER,
  open_date TEXT, open_hour INTEGER,
  spot_id INTEGER, table_id INTEGER, table_name TEXT,
  user_id INTEGER, waiter_name TEXT,
  client_id INTEGER, guests_count INTEGER,
  service_mode INTEGER, pay_type INTEGER, reason TEXT, comment TEXT,
  discount REAL,
  sum_cents INTEGER, payed_sum_cents INTEGER,
  payed_cash_cents INTEGER, payed_card_cents INTEGER, payed_bonus_cents INTEGER,
  payed_cert_cents INTEGER, payed_third_party_cents INTEGER,
  tip_cents INTEGER, round_cents INTEGER,
  profit_cents INTEGER,               -- Poster's total_profit (revenue minus food cost)
  lines_synced INTEGER DEFAULT 0,
  raw TEXT
);
CREATE INDEX IF NOT EXISTS ix_tx_close_date ON transactions(close_date, status);
CREATE INDEX IF NOT EXISTS ix_tx_close_ms ON transactions(date_close_ms);
CREATE INDEX IF NOT EXISTS ix_tx_client ON transactions(client_id);

-- Check lines. qty is the number of items as recorded by Poster. Loose goods are often sold as an item with a
-- size modifier ("10г", "25г"): grams(modificator_name) returns that size in grams (NULL if it is not a weight),
-- so qty * grams(modificator_name) / 1000.0 is the weight sold in kg.
CREATE TABLE IF NOT EXISTS transaction_products (
  line_id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL,
  product_id INTEGER, modification_id TEXT,
  product_name TEXT, modificator_name TEXT,
  category_id INTEGER, weight_flag INTEGER,
  qty REAL,
  product_sum_cents INTEGER,          -- line total before discounts
  payed_sum_cents INTEGER,            -- line revenue actually paid
  discount REAL,
  cost_cents INTEGER,                 -- food cost of the whole line
  profit_cents INTEGER,
  time_ms INTEGER
);
CREATE INDEX IF NOT EXISTS ix_tp_tx ON transaction_products(transaction_id);
CREATE INDEX IF NOT EXISTS ix_tp_product ON transaction_products(product_id);

-- Automatic stock write-offs caused by sales (and transfers). type: 1 = sale write-off, 2 = manual, 4 = transfer.
-- qty is in the ingredient unit (kg / l / pieces), same as stock.qty — already converted from Poster's grams.
CREATE TABLE IF NOT EXISTS writeoffs (
  write_off_id INTEGER PRIMARY KEY, transaction_id INTEGER, storage_id INTEGER,
  ingredient_id INTEGER, product_id INTEGER, qty REAL, unit TEXT, cost_cents INTEGER,
  type INTEGER, time_ms INTEGER, date TEXT
);
CREATE INDEX IF NOT EXISTS ix_wo_ing ON writeoffs(ingredient_id, date);

CREATE TABLE IF NOT EXISTS supplies (
  supply_id INTEGER PRIMARY KEY, storage_id INTEGER, supplier_id INTEGER, supplier_name TEXT,
  date TEXT, sum_cents INTEGER, comment TEXT, deleted INTEGER DEFAULT 0, items_synced INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS supply_items (
  supply_id INTEGER, ingredient_id INTEGER, name TEXT, unit TEXT, qty REAL, sum_cents INTEGER
);
CREATE INDEX IF NOT EXISTS ix_si_supply ON supply_items(supply_id);
CREATE TABLE IF NOT EXISTS wastes (     -- manual write-offs (spoilage etc.)
  waste_id INTEGER PRIMARY KEY, storage_id INTEGER, user_id INTEGER, date TEXT,
  sum_cents INTEGER, reason_name TEXT, deleted INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS clients (
  client_id INTEGER PRIMARY KEY, firstname TEXT, lastname TEXT, phone TEXT, email TEXT, birthday TEXT,
  group_id INTEGER, group_name TEXT, discount_per REAL, bonus_cents INTEGER,
  total_payed_cents INTEGER, date_activated TEXT, comment TEXT, deleted INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS finance_accounts (
  account_id INTEGER PRIMARY KEY, name TEXT, type INTEGER,   -- 1 = bank account, 2 = card, 3 = cash
  balance_cents INTEGER, currency TEXT
);
CREATE TABLE IF NOT EXISTS finance_categories (
  category_id INTEGER PRIMARY KEY, name TEXT, parent_id INTEGER, deleted INTEGER DEFAULT 0
);
-- type: 0 = expense, 1 = income, 2 = transfer. amount_cents is signed (negative = money out).
CREATE TABLE IF NOT EXISTS finance_transactions (
  transaction_id INTEGER PRIMARY KEY, account_id INTEGER, category_id INTEGER, category_name TEXT,
  type INTEGER, amount_cents INTEGER, date TEXT, comment TEXT, user_id INTEGER, deleted INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_fin_date ON finance_transactions(date);

-- LOCAL DATA (not from Poster) ------------------------------------------------------------------
-- Events held at the venue (tastings, ceremonies, workshops). Times are account wall-clock.
CREATE TABLE IF NOT EXISTS events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, host TEXT,        -- host = master / presenter
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,   -- 'YYYY-MM-DD HH:MM'
  spot_id INTEGER, guests INTEGER, ticket_revenue_cents INTEGER DEFAULT 0,  -- sold outside Poster
  host_fee_cents INTEGER,               -- what the host was actually paid, if known
  tags TEXT, notes TEXT, created_at TEXT DEFAULT (datetime('now'))
);

-- User-defined classification of check lines. A dimension (e.g. "format", "level") gets its value
-- from the first matching rule (lowest priority number wins). pattern is a case-insensitive regex.
CREATE TABLE IF NOT EXISTS tag_rules (
  rule_id INTEGER PRIMARY KEY AUTOINCREMENT,
  dimension TEXT NOT NULL, value TEXT NOT NULL,
  field TEXT NOT NULL,                  -- product_name | modificator_name | category_name | any
  pattern TEXT NOT NULL, priority INTEGER DEFAULT 100
);
-- Materialised result of tag_rules: join on line_id.
CREATE TABLE IF NOT EXISTS line_tags (
  line_id INTEGER, dimension TEXT, value TEXT, PRIMARY KEY (line_id, dimension)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_lt_dim ON line_tags(dimension, value);

-- Legacy audit log of the old one-step poster_write (kept for history, no longer written).
CREATE TABLE IF NOT EXISTS write_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT DEFAULT (datetime('now')),
  method TEXT, params TEXT, executed INTEGER, ok INTEGER, response TEXT, actor TEXT
);

-- Writes to Poster proposed by an assistant and approved (or not) by the owner in Telegram.
-- status: pending | rejected | expired | executing | done | mismatch (done, read-back differs)
--         | failed (Poster refused, nothing written) | unknown (no answer: check Poster by hand).
-- Times are UTC 'YYYY-MM-DD HH:MM:SS'. amount_cents = money involved, minor units.
CREATE TABLE IF NOT EXISTS write_ops (
  op_id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT, expires_at TEXT,
  method TEXT, input TEXT, body TEXT, params_hash TEXT, summary TEXT, amount_cents INTEGER,
  idempotency_key TEXT UNIQUE, proposed_by TEXT, revert_of INTEGER, reverted_by INTEGER,
  status TEXT, decided_by TEXT, decided_at TEXT, finished_at TEXT,
  result_id TEXT, response TEXT, verify_note TEXT, tg_message_id INTEGER
);
CREATE INDEX IF NOT EXISTS ix_wops_status ON write_ops(status);
-- Append-only history of every step of every write operation.
CREATE TABLE IF NOT EXISTS write_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, op_id INTEGER, at TEXT, event TEXT, actor TEXT, detail TEXT
);

-- VIEWS (currency units, closed checks only) -------------------------------------------------------
DROP VIEW IF EXISTS v_sales;
CREATE VIEW v_sales AS
SELECT t.transaction_id, t.close_date AS date, t.close_time AS time, t.close_hour AS hour,
       t.close_weekday AS weekday, t.spot_id, t.table_name, t.user_id, t.waiter_name, t.client_id,
       t.guests_count, t.service_mode, t.pay_type, t.discount,
       t.sum_cents / 100.0 AS bill, t.payed_sum_cents / 100.0 AS revenue,
       t.payed_cash_cents / 100.0 AS cash, t.payed_card_cents / 100.0 AS card,
       t.payed_bonus_cents / 100.0 AS paid_bonus, t.profit_cents / 100.0 AS profit
FROM transactions t WHERE t.status = 2;

DROP VIEW IF EXISTS v_sales_lines;
CREATE VIEW v_sales_lines AS
SELECT l.line_id, l.transaction_id, t.close_date AS date, t.close_hour AS hour, t.close_weekday AS weekday,
       t.spot_id, t.client_id, l.product_id, l.product_name, l.modificator_name,
       COALESCE(l.category_id, p.category_id) AS category_id, c.name AS category_name,
       l.weight_flag, l.qty,
       l.product_sum_cents / 100.0 AS list_sum, l.payed_sum_cents / 100.0 AS revenue,
       l.cost_cents / 100.0 AS cost, l.profit_cents / 100.0 AS profit
FROM transaction_products l
JOIN transactions t ON t.transaction_id = l.transaction_id AND t.status = 2
LEFT JOIN products p ON p.product_id = l.product_id
LEFT JOIN categories c ON c.category_id = COALESCE(l.category_id, p.category_id);
`;

export function openDb(dbPath: string): DB {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 10000');
  db.exec(SCHEMA_SQL);
  registerFunctions(db);
  migrate(db);
  return db;
}

/** Separate connection that physically cannot write: used by the `query` tool. */
export function openReadonly(dbPath: string): DB {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 10000');
  db.pragma('query_only = ON');
  registerFunctions(db);
  return db;
}

const rxCache = new Map<string, RegExp | null>();
export function compileRx(pattern: string): RegExp | null {
  let rx = rxCache.get(pattern);
  if (rx === undefined) {
    try { rx = new RegExp(pattern, 'iu'); } catch { rx = null; }
    rxCache.set(pattern, rx);
  }
  return rx;
}

const MIRROR_VERSION = 2;

/**
 * The mirror is a cache of Poster data: when the way rows are derived changes, drop the affected rows
 * and let the next sync rebuild them. Local tables (events, tag_rules, write_log) are never touched.
 */
function migrate(db: DB): void {
  const v = Number(getMeta(db, 'mirror_version') ?? 0);
  if (v >= MIRROR_VERSION) return;
  db.transaction(() => {
    if (v < 2) {
      // v2: write-off quantities normalised to kg / l; HTML entities decoded in modifier names.
      db.prepare('DELETE FROM writeoffs').run();
      db.prepare('UPDATE transactions SET lines_synced = 0').run();
      db.prepare("DELETE FROM meta WHERE key IN ('wo_synced_through', 'tx_synced_through', 'tx_backfill_cursor', 'tx_backfill_done')").run();
    }
    setMeta(db, 'mirror_version', String(MIRROR_VERSION));
  })();
}

/** "25г" → 25, "0,5 кг" → 500, "100 g" → 100; anything that is not a bare weight → null. */
export function gramsOf(text: unknown): number | null {
  if (text == null) return null;
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(кг|kg|гр|г|g)\.?\s*$/iu.exec(String(text));
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  return /^(кг|kg)$/i.test(m[2]) ? n * 1000 : n;
}

function registerFunctions(db: DB): void {
  db.function('grams', { deterministic: true }, (text: unknown) => gramsOf(text));
  // rx(pattern, text): case-insensitive, unicode-aware regex match (SQLite LIKE ignores case only for ASCII).
  db.function('rx', { deterministic: true }, (pattern: unknown, text: unknown) => {
    if (pattern == null || text == null) return 0;
    const rx = compileRx(String(pattern));
    return rx && rx.test(String(text)) ? 1 : 0;
  });
}

export function getMeta(db: DB, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}
export function setMeta(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

/** Build an upsert statement for the given columns (first column list = primary key). */
export function upsert(db: DB, table: string, cols: string[], pk: string[]): Database.Statement {
  const updates = cols.filter((c) => !pk.includes(c)).map((c) => `${c} = excluded.${c}`).join(', ');
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => '@' + c).join(', ')})
    ON CONFLICT(${pk.join(', ')}) DO ${updates ? 'UPDATE SET ' + updates : 'NOTHING'}`;
  return db.prepare(sql);
}
