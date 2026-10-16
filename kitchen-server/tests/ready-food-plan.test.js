const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { pool } = require('../db');
const sheets = require('../lib/sheets-utils');
const router = require('../routes/ready-food');

test('plan sync only adds: manual, removed, completed and prior-day tasks survive', async t => {
  let plan = [100];
  let sheetError = false;
  const tasks = [
    { id: 1, date: '2026-10-16', standard_id: 999, status: 'pending' }, // manual
    { id: 2, date: '2026-10-16', standard_id: 888, status: 'pending' }, // removed from plan
    { id: 3, date: '2026-10-16', standard_id: 777, status: 'done' },
    { id: 4, date: '2026-10-15', standard_id: 123, status: 'pending' },
  ];
  const original = JSON.stringify(tasks);
  const standards = [{ id: 10, item_id: 100, company: 'блюдо' }, { id: 11, item_id: 200, company: 'ГЕ' }];
  const query = pool.query;
  const token = sheets.getAccessToken;
  const fetchSheet = sheets.fetchWithTimeout;
  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    assert.ok(!/\bDELETE\b|\bUPDATE\b/i.test(s), 'plan synchronization must never delete or modify existing tasks');
    if (s.startsWith('SELECT id, item_id')) return { rows: standards.filter(x => x.company === 'блюдо' && params.includes(x.item_id)) };
    if (s.startsWith('SELECT wrapper_id')) return { rows: [{ wrapper_id: 200 }] };
    if (s.startsWith('SELECT id FROM quality_standards')) return { rows: standards.filter(x => x.company === 'ГЕ' && params.includes(x.item_id)) };
    if (s.startsWith('SELECT id FROM quality_tasks')) return { rows: tasks.filter(x => x.date === params[0] && x.standard_id === params[1]) };
    if (s.startsWith('INSERT INTO quality_tasks')) { tasks.push({ id: tasks.length + 1, date: params[0], standard_id: params[1], status: 'pending' }); return { rows: [], rowCount: 1 }; }
    if (s.startsWith('SELECT company')) return { rows: standards.filter(x => x.id === params[0]) };
    throw new Error(`Unexpected SQL: ${s}`);
  };
  sheets.getAccessToken = async () => 'test-token';
  sheets.fetchWithTimeout = async () => ({ json: async () => sheetError ? { error: { message: 'Sheets unavailable' } }
    : { values: [['2026-10-16'], ['ID'], ...plan.map(id => [id])] } });
  const app = express();
  app.use('/api/ready-food', router);
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { pool.query = query; sheets.getAccessToken = token; sheets.fetchWithTimeout = fetchSheet; server.close(); });
  const sync = () => fetch(`http://127.0.0.1:${server.address().port}/api/ready-food/today-plan?date=2026-10-16`);
  assert.equal((await sync()).status, 200);
  assert.equal(tasks.length, 6);
  assert.equal(JSON.stringify(tasks.slice(0, 4)), original);
  await sync();
  assert.equal(tasks.length, 6, 'reopening must not duplicate tasks');
  plan = [101];
  await sync();
  assert.equal(tasks.length, 6, 'removing dishes must not remove their tasks');
  plan = [];
  await sync();
  assert.equal(tasks.length, 6, 'empty plan must keep tasks too');
  sheetError = true;
  assert.equal((await sync()).status, 500);
  assert.equal(tasks.length, 6, 'failed plan read must keep tasks');
  assert.equal(JSON.stringify(tasks.slice(0, 4)), original);
});

test('manual catalog import adds missing rows without deleting old links or overwriting names', async t => {
  const query = pool.query;
  const transaction = pool.withTransaction;
  const products = new Map([[100, 'Edited name'], [999, 'Outside imported file']]);
  const wrappers = new Map([['200|100', 'Edited wrapper'], ['999|999', 'Old relationship']]);
  pool.withTransaction = async fn => fn({ query: (...args) => pool.query(...args) });
  pool.query = async (sql, params) => {
    assert.ok(!/\bDELETE\b|\bUPDATE\b/i.test(sql), 'catalog import must not erase or overwrite data');
    if (sql.startsWith('INSERT INTO ready_food_products')) {
      if (!products.has(params[0])) products.set(params[0], params[1]);
    } else if (sql.startsWith('INSERT INTO ready_food_wrappers')) {
      const key = `${params[0]}|${params[2]}`;
      if (!wrappers.has(key)) wrappers.set(key, params[1]);
    } else throw new Error(`Unexpected SQL: ${sql}`);
    return { rows: [], rowCount: 1 };
  };
  const app = express();
  app.use(express.json());
  app.use('/api/ready-food', router);
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { pool.query = query; pool.withTransaction = transaction; server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/ready-food/seed`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      products: [{ id: 100, name: 'Snapshot name' }, { id: 101, name: 'New' }],
      wrappers: [{ wrapper_id: 200, product_id: 100, wrapper_name: 'Snapshot wrapper' },
        { wrapper_id: 201, product_id: 101, wrapper_name: 'New link' }],
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(products.get(100), 'Edited name');
  assert.equal(products.get(999), 'Outside imported file');
  assert.equal(products.get(101), 'New');
  assert.equal(wrappers.get('200|100'), 'Edited wrapper');
  assert.equal(wrappers.get('999|999'), 'Old relationship');
  assert.equal(wrappers.get('201|101'), 'New link');
});
