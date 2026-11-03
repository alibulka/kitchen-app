const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const date = '2026-10-28';
const item = {
  item_id: 123, name: 'ДХ тест', to_kitchen: 40, to_kitchen_excess: 7,
  label_date: date, label_date_excess: date,
};

function setup(file, method, column) {
  const mappings = new Map(), sheet = new Map(), writes = [];
  let nextRow = 10, fail = false;
  const key = params => JSON.stringify(params.slice(0, 4));
  const pool = { query: async (sql, params) => {
    if (sql.startsWith('SELECT')) {
      return { rows: mappings.has(key(params)) ? [{ row_num: mappings.get(key(params)) }] : [] };
    }
    assert.match(sql, /INSERT INTO shift_dh_sheet_rows/);
    mappings.set(key(params), params[4]);
    return { rows: [] };
  } };
  const utils = {
    sheetRowKey: name => `test-file:${name}`,
    getAccessToken: async () => 'test',
    findFirstEmptyRowInColA: async () => nextRow++,
    writeCellsToSheet: async (_token, title, rows) => {
      if (fail) throw new Error('Google unavailable');
      writes.push({ title, rows });
      for (const row of rows) {
        const cells = sheet.get(row.rowNum) || {};
        for (const cell of row.cells) cells[cell.col] = cell.value;
        sheet.set(row.rowNum, cells);
      }
    },
  };
  const context = { module: { exports: {} }, require: name => {
    if (name === './sheets-utils') return utils;
    if (name === './kitchen-report-identities') return { prepareKitchenReportRows: async rows => rows };
    if (name === '../db') return { pool };
    if (name === './kitchen-distribution-rows') return require('../lib/kitchen-distribution-rows');
    throw new Error(`Unexpected dependency: ${name}`);
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib', file), 'utf8'), context);
  return {
    append: items => context.module.exports[method](items, date),
    sheet, writes, mappings, fail: value => { fail = value; },
    quantities: () => [...sheet.values()].map(row => row[column]),
  };
}

for (const [file, method, column] of [
  ['kitchen-residues-sheet.js', 'appendToKitchenResidues', 'F'],
  ['kitchen-transfer-sheet.js', 'appendToKitchenTransfer', 'G'],
]) {
  test(`${file}: same label date produces one summed row; retries update it`, async () => {
    const s = setup(file, method, column);
    const result = await s.append([item]);
    assert.equal(result.appended, 1);
    assert.deepEqual(s.quantities(), [47]);
    assert.equal(s.sheet.get(10).D, '28.10.2026');
    assert.equal(s.sheet.get(10).E, '=D10+180');
    await s.append([{ ...item, to_kitchen: '41', to_kitchen_excess: '8' }]);
    assert.deepEqual(s.quantities(), [49]);
    assert.equal(s.mappings.size, 1);
  });

  test(`${file}: different or missing label dates remain separate`, async () => {
    for (const dates of [
      { label_date_excess: '2026-10-29' },
      { label_date: '', label_date_excess: '' },
      { label_date_excess: '' },
    ]) {
      const s = setup(file, method, column);
      await s.append([{ ...item, ...dates }]);
      assert.deepEqual(s.quantities(), [40, 7]);
    }
  });

  test(`${file}: different item IDs never combine`, async () => {
    const s = setup(file, method, column);
    await s.append([item, { ...item, item_id: 124 }]);
    assert.deepEqual(s.quantities(), [47, 47]);
    assert.deepEqual([...s.sheet.values()].map(row => row.A), ['123', '124']);
  });

  test(`${file}: split → merge → retry → split reuses rows, preserves manual columns`, async () => {
    const s = setup(file, method, column);
    const split = { ...item, label_date_excess: '2026-10-29' };
    await s.append([split]);
    s.sheet.get(11).H = 'отметка склада';
    s.sheet.get(11).C = 'ручная запись';
    await s.append([item]);
    assert.deepEqual(s.quantities(), [47, 0]);
    const mergedWrite = s.writes.at(-1).rows;
    assert.equal(mergedWrite.length, 2); // one atomic Google batch
    assert.equal(mergedWrite[1].cells.length, 1);
    assert.equal(mergedWrite[1].cells[0].col, column);
    await s.append([item]);
    assert.deepEqual(s.quantities(), [47, 0]);
    await s.append([split]);
    assert.deepEqual(s.quantities(), [40, 7]);
    assert.equal(s.sheet.size, 2);
    assert.equal(s.sheet.get(11).H, 'отметка склада');
    assert.equal(s.sheet.get(11).C, 'ручная запись');
    assert.equal(s.sheet.get(11).D, '29.10.2026');
  });

  test(`${file}: initial merge can later split`, async () => {
    const s = setup(file, method, column);
    await s.append([item]);
    await s.append([{ ...item, label_date_excess: '2026-10-29' }]);
    assert.deepEqual(s.quantities(), [40, 7]);
    assert.equal(s.sheet.size, 2);
  });

  test(`${file}: only positive quantities are exported`, async () => {
    for (const [normal, excess, expected] of [[0, 7, [7]], [40, 0, [40]], [0, 0, []]]) {
      const s = setup(file, method, column);
      await s.append([{ ...item, to_kitchen: normal, to_kitchen_excess: excess }]);
      assert.deepEqual(s.quantities(), expected);
    }
  });

  test(`${file}: failed merge does not report success and retry remains possible`, async () => {
    const s = setup(file, method, column);
    await s.append([{ ...item, label_date_excess: '2026-10-29' }]);
    s.fail(true);
    await assert.rejects(s.append([item]), /Google unavailable/);
    assert.deepEqual(s.quantities(), [40, 7]);
    s.fail(false);
    await s.append([item]);
    assert.deepEqual(s.quantities(), [47, 0]);
  });
}
