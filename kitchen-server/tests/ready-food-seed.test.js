const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { seedReadyFood, seedStatements } = require('../lib/ready-food-seed');

test('full catalog contains only supported data inserts, including multiline descriptions', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'replit-seed.sql'), 'utf8');
  const statements = seedStatements(source);
  assert.equal(statements.filter(s => s.startsWith('INSERT INTO ready_food_products(')).length, 108);
  assert.equal(statements.filter(s => s.startsWith('INSERT INTO ready_food_wrappers(')).length, 405);
  const standards = statements.filter(s => s.startsWith('INSERT INTO quality_standards('));
  assert.equal(standards.length, 374);
  standards.forEach(s => assert.match(s, /ON CONFLICT DO NOTHING$/));
  assert.ok(!statements.some(s => /^(ALTER|CREATE|DELETE|UPDATE|DROP)\b/.test(s)));
  assert.equal(seedStatements("INSERT INTO ready_food_products(id,name) VALUES(1,'a; -- b''c\nnext') ON CONFLICT DO NOTHING;").length, 1);
  assert.throws(() => seedStatements('DELETE FROM quality_standards;'), /Недопустимая/);
  assert.throws(() => seedStatements("INSERT INTO ready_food_products(id,name) VALUES(1,'x);"), /Незавершённый/);
});

test('data import preserves occupied IDs and custom descriptions, fills missing data once, rolls back failures',
  { skip: !process.env.DATABASE_URL }, async t => {
    const { pool } = require('../db');
    const client = await pool.connect();
    t.after(async () => { await client.query('ROLLBACK'); client.release(); await pool.end(); });
    await client.query('BEGIN');
    // Temporary tables shadow development tables; the transaction is rolled back.
    await client.query(`
      CREATE TEMP TABLE data_migrations (name TEXT PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE ready_food_products (id INTEGER PRIMARY KEY, name TEXT) ON COMMIT DROP;
      CREATE TEMP TABLE ready_food_wrappers (
        wrapper_id INTEGER, wrapper_name TEXT, product_id INTEGER, process_description TEXT,
        PRIMARY KEY(wrapper_id, product_id)
      ) ON COMMIT DROP;
      CREATE TEMP TABLE quality_standards (
        id SERIAL PRIMARY KEY, item_id INTEGER, name TEXT, company TEXT,
        appearance TEXT, color TEXT, taste_smell TEXT, consistency TEXT, always_check INTEGER
      ) ON COMMIT DROP;
      INSERT INTO quality_standards(id,item_id,name,company) VALUES(284,123,'Существующий эталон','EE');
      INSERT INTO quality_standards(id,item_id,name,company) VALUES(900,1299209,'Своё описание боула','блюдо');
      INSERT INTO data_migrations(name) VALUES('ready_food_catalog_and_standards_v2');
      INSERT INTO ready_food_wrappers VALUES(81,'Существующее название',1298406,NULL);
    `);
    const source = fs.readFileSync(path.join(__dirname, '..', 'replit-seed.sql'), 'utf8');
    const wrapped = { withTransaction: async fn => {
      await client.query('SAVEPOINT seed_test');
      try { const value = await fn(client); await client.query('RELEASE SAVEPOINT seed_test'); return value; }
      catch (err) { await client.query('ROLLBACK TO SAVEPOINT seed_test'); throw err; }
    } };
    const result = await seedReadyFood(wrapped, { postgres: true, source });
    assert.equal(result.standards, 373);
    assert.deepEqual((await client.query('SELECT id,item_id,name,company FROM quality_standards WHERE id=284')).rows,
      [{ id: 284, item_id: 123, name: 'Существующий эталон', company: 'EE' }]);
    assert.equal((await client.query("SELECT COUNT(*)::int AS n FROM quality_standards WHERE company='блюдо' AND item_id=1293534")).rows[0].n, 1);
    assert.deepEqual((await client.query("SELECT id,name FROM quality_standards WHERE company='блюдо' AND item_id=1299209")).rows,
      [{ id: 900, name: 'Своё описание боула' }]);
    assert.deepEqual((await client.query("SELECT company,COUNT(*)::int AS n FROM quality_standards WHERE company IN ('блюдо','ГЕ') GROUP BY company ORDER BY company")).rows,
      [{ company: 'ГЕ', n: 266 }, { company: 'блюдо', n: 108 }]);
    const wrapper = (await client.query('SELECT * FROM ready_food_wrappers WHERE wrapper_id=81 AND product_id=1298406')).rows[0];
    assert.equal(wrapper.wrapper_name, 'Существующее название');
    assert.equal(wrapper.process_description, 'Фасовка');
    assert.equal((await client.query("SELECT nextval('quality_standards_id_seq')::int AS id")).rows[0].id, 1274);
    await client.query("UPDATE ready_food_wrappers SET process_description='Правка пользователя' WHERE wrapper_id=81");
    assert.deepEqual(await seedReadyFood(wrapped, { postgres: true, source }), { skipped: true });
    await client.query("SELECT setval('quality_standards_id_seq',2000,true)");
    await client.query('DELETE FROM data_migrations');
    await seedReadyFood(wrapped, { postgres: true, source });
    assert.equal((await client.query("SELECT nextval('quality_standards_id_seq')::int AS id")).rows[0].id, 2001);
    assert.equal((await client.query('SELECT process_description FROM ready_food_wrappers WHERE wrapper_id=81 LIMIT 1')).rows[0].process_description, 'Правка пользователя');
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM quality_standards')).rows[0].n, 375);
    await client.query('DELETE FROM data_migrations');
    const broken = "INSERT INTO ready_food_products(id,name) VALUES(999,'rollback') ON CONFLICT DO NOTHING;\n" +
      "INSERT INTO quality_standards(missing_column) VALUES(1);";
    await assert.rejects(seedReadyFood(wrapped, { postgres: true, source: broken }), /Некорректная запись/);
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM ready_food_products WHERE id=999')).rows[0].n, 0);
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM data_migrations')).rows[0].n, 0);
  });
