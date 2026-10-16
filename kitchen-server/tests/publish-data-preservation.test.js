const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

test('full startup preserves existing shifts, facts, tasks, standards, acts and photos on upgrade',
  { skip: !process.env.DATABASE_URL }, async t => {
    const { pool } = require('../db');
    const client = await pool.connect();
    t.after(async () => { await client.query('ROLLBACK'); client.release(); await pool.end(); });
    await client.query('BEGIN');
    const schema = `publish_safety_${process.pid}`;
    await client.query(`CREATE SCHEMA "${schema}"`);
    // No public fallback: all tables and sequences must stay in this rolled-back schema.
    await client.query(`SET LOCAL search_path TO "${schema}", pg_catalog`);
    let serial = 0;
    const adapter = {
      query: async (sql, params) => {
        const savepoint = `query_${++serial}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          const result = await client.query(sql, params);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (error) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
          throw error;
        }
      },
      withTransaction: async fn => {
        const savepoint = `transaction_${++serial}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          const result = await fn(adapter);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (error) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          throw error;
        }
      },
    };
    const dbFile = path.join(__dirname, '..', 'db.js');
    const source = fs.readFileSync(dbFile, 'utf8');
    const init = vm.runInNewContext(source.slice(0, source.indexOf('\nlet pool;')) + '\ninitDb;',
      { require: createRequire(dbFile), process, console: { log() {} } });
    await init(adapter);
    await client.query(`
      DELETE FROM quality_standards;
      INSERT INTO quality_standards(id,item_id,name,company,appearance,always_check)
        SELECT n,10000+n,'Existing standard '||n,'EE','Existing description '||n,1
        FROM generate_series(1,361) n;
      INSERT INTO employees(id,name,shop) VALUES('safety-test','Test employee','Test shop');
      INSERT INTO techcards(id,name) VALUES(5000,'Existing techcard');
      INSERT INTO shifts(date,techcard_id,extra_json) VALUES('2026-10-15',5000,'{"manualDhItems":[{"item_id":9132,"fact":251}]}');
      INSERT INTO shift_facts_n(shift_date,station_key,item_id,line_idx,value) VALUES('2026-10-15','meat','5',0,251);
      INSERT INTO shift_item_status(shift_date,station_key,item_id,done,done_at,skip_reason)
        VALUES('2026-10-15','meat','5',1,'2026-10-15T10:00:00Z','no_material');
      INSERT INTO quality_tasks(id,date,standard_id,status) VALUES
        (5000,'2026-10-15',284,'pending'),(5001,'2026-10-15',285,'done');
      INSERT INTO quality_photos(task_id,filename) VALUES(5000,'existing-task.jpg');
      INSERT INTO quality_standard_photos(standard_id,filename) VALUES(284,'existing-standard.jpg');
      INSERT INTO quality_task_results(task_id,field_name,result,comment)
        VALUES(5000,'Existing field','pass','Existing comment');
      INSERT INTO act_templates(id,name) VALUES(5000,'Existing template');
      INSERT INTO acts(id,template_id,date,status) VALUES(5000,5000,'2026-10-15','draft');
      INSERT INTO act_photos(act_id,filename) VALUES(5000,'existing-act.jpg');
      INSERT INTO technologist_tasks(id,title,planned_date,description,status)
        VALUES(5000,'Existing task','2026-10-15','Existing text','cancelled');
      UPDATE ready_food_products SET name='Existing edited name' WHERE id=1005000;
      UPDATE ready_food_wrappers SET process_description='Existing edited process' WHERE wrapper_id=81;
      DELETE FROM data_migrations WHERE name IN ('ready_food_catalog_and_standards_v2','ready_food_standards_by_item_v3','ready_food_seed_v1');
      SELECT setval('quality_standards_id_seq',1000,true);
    `);
    // Reproduce the old published import: fixed IDs skip 77 occupied slots.
    const { seedStatements } = require('../lib/ready-food-seed');
    const snapshot = fs.readFileSync(path.join(__dirname, '..', 'replit-seed.sql'), 'utf8');
    for (const sql of seedStatements(snapshot).filter(s => s.startsWith('INSERT INTO quality_standards('))) {
      await client.query(sql);
    }
    await client.query("INSERT INTO data_migrations(name) VALUES('ready_food_catalog_and_standards_v2')");
    const tables = [
      'employees', 'techcards', 'shifts', 'shift_facts_n', 'shift_item_status',
      'quality_tasks', 'quality_photos', 'quality_standard_photos', 'quality_task_results',
      'act_templates', 'acts', 'act_photos', 'technologist_tasks',
      'ready_food_products', 'ready_food_wrappers',
    ];
    async function fingerprint(table, where = '') {
      return (await client.query(`SELECT COUNT(*)::int AS n,
        md5(COALESCE(string_agg(md5(row_to_json(t)::text),'' ORDER BY md5(row_to_json(t)::text)),'')) AS hash
        FROM ${table} t ${where}`)).rows[0];
    }
    const before = new Map();
    for (const table of tables) before.set(table, await fingerprint(table));
    const standardsBefore = await fingerprint('quality_standards', 'WHERE id<=361');
    const importedBefore = await fingerprint('quality_standards', 'WHERE id>361');
    await init(adapter);
    for (const table of tables) assert.deepEqual(await fingerprint(table), before.get(table), `${table} must remain unchanged`);
    assert.deepEqual(await fingerprint('quality_standards', 'WHERE id<=361'), standardsBefore);
    assert.deepEqual(await fingerprint('quality_standards', 'WHERE id>361 AND id<=658'), importedBefore);
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM quality_standards WHERE id>361')).rows[0].n, 374);
    assert.equal((await client.query("SELECT COUNT(*)::int AS n FROM quality_standards WHERE company='блюдо'")).rows[0].n, 108);
    assert.equal((await client.query('SELECT last_value::int AS id FROM quality_standards_id_seq')).rows[0].id, 1077);
    // Another restart must not alter existing rows or re-import the snapshot.
    const allStandards = await fingerprint('quality_standards');
    await init(adapter);
    assert.deepEqual(await fingerprint('quality_standards'), allStandards);
    for (const table of tables) assert.deepEqual(await fingerprint(table), before.get(table), `${table} must survive another restart`);
  });
