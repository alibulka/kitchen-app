const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const sqlite = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'kitchen.db'));
sqlite.exec('PRAGMA journal_mode = WAL;');
sqlite.exec('PRAGMA foreign_keys = ON;');

// ─── Миграции ────────────────────────────────────────────────────────────────

const migrations = [
  "ALTER TABLE items ADD COLUMN yield_amount REAL NOT NULL DEFAULT 0",
  `CREATE TABLE IF NOT EXISTS sub_prep_ingredients (
    item_id     INTEGER NOT NULL,
    sub_item_id INTEGER NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    ing_id      INTEGER NOT NULL,
    ing_name    TEXT    NOT NULL,
    plan_amount REAL    NOT NULL DEFAULT 0,
    unit        TEXT    NOT NULL DEFAULT 'г',
    PRIMARY KEY (item_id, sub_item_id, sort_order)
  )`,
];
for (const sql of migrations) {
  try { sqlite.exec(sql); } catch {}
}

// Добавляем done_at / skip_reason / skip_at к shift_item_status если нет
{
  const cols = sqlite.prepare('PRAGMA table_info(shift_item_status)').all();
  if (cols.length > 0 && !cols.some(c => c.name === 'done_at')) {
    sqlite.exec(`ALTER TABLE shift_item_status ADD COLUMN done_at TEXT`);
    console.log('Migration: added done_at to shift_item_status');
  }
  if (cols.length > 0 && !cols.some(c => c.name === 'skip_reason')) {
    sqlite.exec(`ALTER TABLE shift_item_status ADD COLUMN skip_reason TEXT`);
    console.log('Migration: added skip_reason to shift_item_status');
  }
  if (cols.length > 0 && !cols.some(c => c.name === 'skip_at')) {
    sqlite.exec(`ALTER TABLE shift_item_status ADD COLUMN skip_at TEXT`);
    console.log('Migration: added skip_at to shift_item_status');
  }
}
sqlite.exec(`CREATE TABLE IF NOT EXISTS station_config (
  station_key TEXT PRIMARY KEY,
  start_time  TEXT NOT NULL DEFAULT '09:00'
)`);
sqlite.exec(`CREATE TABLE IF NOT EXISTS shift_station_start (
  shift_date  TEXT NOT NULL,
  station_key TEXT NOT NULL,
  start_time  TEXT NOT NULL,
  PRIMARY KEY (shift_date, station_key)
)`);

sqlite.exec(`CREATE TABLE IF NOT EXISTS technologist_tasks (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  title               TEXT NOT NULL,
  planned_date        TEXT NOT NULL,
  actual_completed_at TEXT,
  description         TEXT NOT NULL DEFAULT '',
  result              TEXT,
  cancel_reason       TEXT,
  cancelled_at        TEXT,
  status              TEXT NOT NULL DEFAULT 'new'
                      CHECK (status IN ('new', 'completed', 'cancelled')),
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
)`);
{
  const cols = sqlite.prepare('PRAGMA table_info(technologist_tasks)').all();
  if (!cols.some(c => c.name === 'cancelled_at')) {
    sqlite.exec('ALTER TABLE technologist_tasks ADD COLUMN cancelled_at TEXT');
  }
}
sqlite.exec(`CREATE INDEX IF NOT EXISTS idx_tt_status_date ON technologist_tasks(status, planned_date)`);

// Добавляем company к techcards если нет
{
  const cols = sqlite.prepare('PRAGMA table_info(techcards)').all();
  if (!cols.some(c => c.name === 'company')) {
    sqlite.exec(`ALTER TABLE techcards ADD COLUMN company TEXT NOT NULL DEFAULT 'EE'`);
    console.log('Migration: added company to techcards');
  }
}

// Archive individual shop memberships without removing the employee identity.
{
  const cols = sqlite.prepare('PRAGMA table_info(employees)').all();
  if (cols.length > 0 && !cols.some(c => c.name === 'archived_shops')) {
    sqlite.exec("ALTER TABLE employees ADD COLUMN archived_shops TEXT NOT NULL DEFAULT '[]'");
  }
}

// Добавляем ud_techcard_id к shifts если нет
{
  const cols = sqlite.prepare('PRAGMA table_info(shifts)').all();
  if (!cols.some(c => c.name === 'ud_techcard_id')) {
    sqlite.exec(`ALTER TABLE shifts ADD COLUMN ud_techcard_id INTEGER REFERENCES techcards(id)`);
    console.log('Migration: added ud_techcard_id to shifts');
  }
}

// Добавляем source к techcard_pack_lines если нет
{
  const cols = sqlite.prepare('PRAGMA table_info(techcard_pack_lines)').all();
  if (cols.length > 0 && !cols.some(c => c.name === 'source')) {
    sqlite.exec(`ALTER TABLE techcard_pack_lines ADD COLUMN source TEXT NOT NULL DEFAULT 'EE'`);
    console.log('Migration: added source to techcard_pack_lines');
  }
}

// Добавляем grandparent_item_id если его нет (контекстно-зависимые граммовки подзаготовок)
{
  const cols = sqlite.prepare('PRAGMA table_info(sub_prep_ingredients)').all();
  if (!cols.some(c => c.name === 'grandparent_item_id')) {
    sqlite.exec(`
      BEGIN;
      CREATE TABLE sub_prep_ingredients_v2 (
        grandparent_item_id INTEGER NOT NULL DEFAULT 0,
        item_id             INTEGER NOT NULL,
        sub_item_id         INTEGER NOT NULL,
        sort_order          INTEGER NOT NULL DEFAULT 0,
        ing_id              INTEGER NOT NULL,
        ing_name            TEXT    NOT NULL,
        plan_amount         REAL    NOT NULL DEFAULT 0,
        unit                TEXT    NOT NULL DEFAULT 'г',
        PRIMARY KEY (grandparent_item_id, item_id, sub_item_id, sort_order)
      );
      INSERT INTO sub_prep_ingredients_v2
        SELECT 0, item_id, sub_item_id, sort_order, ing_id, ing_name, plan_amount, unit
        FROM sub_prep_ingredients;
      DROP TABLE sub_prep_ingredients;
      ALTER TABLE sub_prep_ingredients_v2 RENAME TO sub_prep_ingredients;
      COMMIT;
    `);
    console.log('Migration: added grandparent_item_id to sub_prep_ingredients');
  }
}

// Таблицы контроля качества
sqlite.exec(`CREATE TABLE IF NOT EXISTS quality_standards (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id      INTEGER,
  name         TEXT NOT NULL,
  company      TEXT NOT NULL DEFAULT 'EE',
  appearance   TEXT,
  color        TEXT,
  taste_smell  TEXT,
  consistency  TEXT,
  always_check INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
)`);
sqlite.exec(`CREATE TABLE IF NOT EXISTS quality_check_fields (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  standard_id       INTEGER NOT NULL REFERENCES quality_standards(id) ON DELETE CASCADE,
  field_name        TEXT NOT NULL,
  field_description TEXT,
  sort_order        INTEGER NOT NULL DEFAULT 0
)`);
{
  const cols=sqlite.prepare('PRAGMA table_info(quality_check_fields)').all();
  if(cols.length>0&&!cols.some(c=>c.name==='field_description')){
    sqlite.exec('ALTER TABLE quality_check_fields ADD COLUMN field_description TEXT');
  }
}
sqlite.exec(`CREATE TABLE IF NOT EXISTS quality_tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  date        TEXT NOT NULL,
  standard_id INTEGER NOT NULL REFERENCES quality_standards(id),
  status      TEXT NOT NULL DEFAULT 'pending',
  assigned_to TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
)`);
{
  const cols=sqlite.prepare('PRAGMA table_info(quality_tasks)').all();
  if(cols.length>0&&!cols.some(c=>c.name==='assigned_to')){
    sqlite.exec('ALTER TABLE quality_tasks ADD COLUMN assigned_to TEXT');
  }
}
sqlite.exec(`CREATE TABLE IF NOT EXISTS quality_task_results (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     INTEGER NOT NULL REFERENCES quality_tasks(id) ON DELETE CASCADE,
  field_name  TEXT NOT NULL,
  result      TEXT,
  comment     TEXT,
  action      TEXT
)`);
sqlite.exec(`CREATE TABLE IF NOT EXISTS quality_photos (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     INTEGER NOT NULL REFERENCES quality_tasks(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
sqlite.exec(`CREATE TABLE IF NOT EXISTS quality_standard_photos (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  standard_id INTEGER NOT NULL REFERENCES quality_standards(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// Добавляем "Главный технолог" в shops если нет
{
  const shops=sqlite.prepare("SELECT name FROM shops WHERE name='Главный технолог'").all();
  if(!shops.length){
    const maxOrder=sqlite.prepare('SELECT MAX(sort_order) as m FROM shops').get();
    sqlite.prepare('INSERT INTO shops(name,sort_order) VALUES(?,?)').run('Главный технолог',(maxOrder?.m||0)+1);
  }
}

// Миграция: новые колонки актов проработки
{
  const cols = sqlite.prepare('PRAGMA table_info(acts)').all().map(c => c.name);
  if (cols.length > 0) {
    if (!cols.includes('product_name')) sqlite.exec("ALTER TABLE acts ADD COLUMN product_name TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('manufacturer'))  sqlite.exec("ALTER TABLE acts ADD COLUMN manufacturer TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('conclusion'))    sqlite.exec("ALTER TABLE acts ADD COLUMN conclusion TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('gross_mass'))    sqlite.exec('ALTER TABLE acts ADD COLUMN gross_mass REAL');
    if (!cols.includes('defrost_mass'))  sqlite.exec('ALTER TABLE acts ADD COLUMN defrost_mass REAL');
    if (!cols.includes('source_product_name')) sqlite.exec('ALTER TABLE acts ADD COLUMN source_product_name TEXT');
    if (!cols.includes('supplier')) sqlite.exec("ALTER TABLE acts ADD COLUMN supplier TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('source_row')) sqlite.exec('ALTER TABLE acts ADD COLUMN source_row TEXT');
    if (!cols.includes('source_sheet')) sqlite.exec('ALTER TABLE acts ADD COLUMN source_sheet TEXT');
    if (!cols.includes('first_completed_at')) sqlite.exec('ALTER TABLE acts ADD COLUMN first_completed_at TEXT');
    sqlite.exec("UPDATE acts SET first_completed_at=updated_at WHERE first_completed_at IS NULL AND status='done'");
    sqlite.exec("UPDATE acts SET source_row='236716915' || substr(source_row, 10) WHERE source_row LIKE '750743492:%'");
    sqlite.exec("UPDATE acts SET source_row='184249890' || substr(source_row, 10) WHERE source_row LIKE '255104827:%'");
  }
}

sqlite.exec(`CREATE TABLE IF NOT EXISTS shift_dh_storage (
  shift_date TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  to_kitchen REAL NOT NULL DEFAULT 0,
  to_storage REAL NOT NULL DEFAULT 0,
  label_date TEXT,
  PRIMARY KEY (shift_date, item_id)
)`);
{
  const dhCols = sqlite.prepare('PRAGMA table_info(shift_dh_storage)').all().map(c => c.name);
  if (!dhCols.includes('label_date')) sqlite.exec('ALTER TABLE shift_dh_storage ADD COLUMN label_date TEXT');
  if (!dhCols.includes('to_kitchen_excess')) sqlite.exec('ALTER TABLE shift_dh_storage ADD COLUMN to_kitchen_excess REAL NOT NULL DEFAULT 0');
  if (!dhCols.includes('label_date_excess')) sqlite.exec('ALTER TABLE shift_dh_storage ADD COLUMN label_date_excess TEXT');
}
{
  const cols = sqlite.prepare('PRAGMA table_info(shifts)').all().map(c => c.name);
  if (cols.length && !cols.includes('extra_json')) {
    sqlite.exec("ALTER TABLE shifts ADD COLUMN extra_json TEXT NOT NULL DEFAULT '{}'");
  }
}

// Миграция: process_description в ready_food_wrappers
{
  const rfwCols = sqlite.prepare("PRAGMA table_info(ready_food_wrappers)").all().map(c => c.name);
  if (rfwCols.length > 0 && !rfwCols.includes('process_description')) {
    sqlite.exec('ALTER TABLE ready_food_wrappers ADD COLUMN process_description TEXT');
    console.log('Migration: added process_description to ready_food_wrappers');
  }
}

// ─── SQL: pg → SQLite ────────────────────────────────────────────────────────

// Конвертируем подмножество pg-синтаксиса в SQLite.
// Возвращает {sql, params} — params могут быть расширены если $N повторяются.
function normalize(sql, params = []) {
  let outParams = [];
  // Заменяем $N на ? и строим правильный массив params (с дублированием если $N повторяется)
  const outSql = sql.replace(/\$(\d+)/g, (_, n) => {
    outParams.push(params[Number(n) - 1]);
    return '?';
  });

  return {
    sql: outSql
      .replace(/NOW\(\)::text/gi, "datetime('now')")
      .replace(/NOW\(\)/gi,       "datetime('now')")
      .replace(/SERIAL PRIMARY KEY/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
      .replace(/SMALLINT/gi, 'INTEGER')
      .replace(/\bRETURNING\b[^;]*/gi, ''),
    params: outParams.length > 0 ? outParams : params,
  };
}

function execQuery(sql, params = []) {
  const { sql: s, params: p } = normalize(sql, params);
  try {
    if (/^\s*(SELECT|WITH)/i.test(s)) {
      const rows = p.length ? sqlite.prepare(s).all(...p) : sqlite.prepare(s).all();
      return { rows };
    }
    // INSERT ... RETURNING ... — выполняем INSERT, затем SELECT вставленной строки
    if (/returning/i.test(sql)) {
      const tableMatch = s.match(/INSERT\s+INTO\s+(\w+)/i);
      const info = p.length ? sqlite.prepare(s).run(...p) : sqlite.prepare(s).run();
      if (tableMatch) {
        const rows = sqlite.prepare(`SELECT * FROM ${tableMatch[1]} WHERE rowid=?`).all(info.lastInsertRowid);
        return { rows: rows.length ? rows : [{ id: info.lastInsertRowid }] };
      }
      return { rows: [{ id: info.lastInsertRowid }] };
    }
    // INSERT / UPDATE / DELETE
    const info = p.length ? sqlite.prepare(s).run(...p) : sqlite.prepare(s).run();
    return { rows: [], rowCount: info.changes };
  } catch (e) {
    throw new Error(`SQLite error: ${e.message}\nSQL: ${s}\nParams: ${JSON.stringify(p)}`);
  }
}

// ─── Pool ────────────────────────────────────────────────────────────────────

let transactionQueue = Promise.resolve();

const pool = {
  async query(sql, params) {
    if (/^\s*BEGIN\s*$/i.test(sql))    { sqlite.exec('BEGIN');    return { rows: [] }; }
    if (/^\s*COMMIT\s*$/i.test(sql))   { sqlite.exec('COMMIT');   return { rows: [] }; }
    if (/^\s*ROLLBACK\s*$/i.test(sql)) { sqlite.exec('ROLLBACK'); return { rows: [] }; }
    return execQuery(sql, params);
  },

  async connect() {
    return { query: pool.query.bind(pool), release() {} };
  },

  // Выполняет fn(client) внутри транзакции. При ошибке — откат.
  withTransaction(fn) {
    const transaction = transactionQueue.then(async () => {
      sqlite.exec('BEGIN');
      try {
        const result = await fn({ query: pool.query.bind(pool) });
        sqlite.exec('COMMIT');
        return result;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    });
    transactionQueue = transaction.catch(() => {});
    return transaction;
  },
};

module.exports = { pool };
