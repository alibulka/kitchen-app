const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const header = ['', 'ОХЛАЖДЕНКА', '', 'ЗАМОРОЗКА'];
const chilledName = 'ДХ Курица филе грудки / Кусок 150 гр (300 гр)';
const library = [header, ['8979', chilledName, '12786', 'ДХ ЗАМ Курица']];
const frozen = {
  item_id: 12786, name: 'ДХ ЗАМ Курица', to_kitchen: 40,
  to_kitchen_excess: 7, label_date: '2026-11-03', label_date_excess: '2026-11-03',
};

function load(file, dependencies) {
  const context = { module: { exports: {} }, require: name => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency ${name}`);
    return dependencies[name];
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib', file), 'utf8'), context);
  return context.module.exports;
}

function setup(file, method) {
  let values = library, status = 200, nextRow = 10;
  const mappings = new Map(), sheet = new Map(), requests = [], writes = [];
  const utils = {
    sheetRowKey: name => `destination:${name}`,
    getAccessToken: async () => 'test',
    fetchWithTimeout: async (url, options) => {
      requests.push({ url, options });
      return { ok: status === 200, status, json: async () => status === 200
        ? { values } : { error: { message: 'Permission denied' } } };
    },
    findFirstEmptyRowInColA: async () => nextRow++,
    writeCellsToSheet: async (_token, title, rows) => {
      writes.push({ title, rows });
      for (const row of rows) {
        const cells = sheet.get(row.rowNum) || {};
        for (const cell of row.cells) cells[cell.col] = cell.value;
        sheet.set(row.rowNum, cells);
      }
    },
  };
  const pool = { query: async (sql, params) => {
    const key = JSON.stringify(params.slice(0, 4));
    if (sql.startsWith('SELECT')) return { rows: mappings.has(key) ? [{ row_num: mappings.get(key) }] : [] };
    mappings.set(key, params[4]);
    return { rows: [] };
  } };
  const identity = load('kitchen-report-identities.js', { './sheets-utils': utils });
  const writer = load(file, {
    './sheets-utils': utils, '../db': { pool },
    './kitchen-report-identities': identity,
    './kitchen-distribution-rows': require('../lib/kitchen-distribution-rows'),
  });
  return {
    append: items => writer[method](items, '2026-11-03'),
    mappings, sheet, requests, writes,
    setLibrary: rows => { values = rows; },
    deny: () => { status = 403; },
  };
}

for (const [file, method, quantity] of [
  ['kitchen-residues-sheet.js', 'appendToKitchenResidues', 'F'],
  ['kitchen-transfer-sheet.js', 'appendToKitchenTransfer', 'G'],
]) {
  test(`${file}: aliases only exported A/B; source ID, input, qty and dates remain unchanged`, async () => {
    const s = setup(file, method), before = JSON.stringify(frozen);
    await s.append([frozen]);
    const cells = s.sheet.get(10);
    assert.equal(cells.A, '8979');
    assert.equal(cells.B, chilledName);
    assert.equal(cells[quantity], 47);
    assert.equal(cells.D, '03.11.2026');
    assert.equal(cells.E, '=D10+180');
    assert.equal(JSON.parse([...s.mappings.keys()][0])[1], 12786);
    assert.equal(JSON.stringify(frozen), before);
    assert.match(decodeURIComponent(s.requests[0].url), /1CbQzuYzJ7vfzNfm3tb1UgyvIZO8Rh7bI9dXlMgv0FSQ\/values\/'Библиотека ДХ ЗАМ'!A:D/);
    assert.equal(s.requests[0].options.method, undefined); // GET only
  });

  test(`${file}: retry and changed library update original row, without duplicate bindings`, async () => {
    const s = setup(file, method);
    await s.append([frozen]);
    s.setLibrary([header, ['9000', 'ДХ Новое название', '12786']]);
    await s.append([{ ...frozen, to_kitchen: 41 }]);
    assert.equal(s.sheet.size, 1);
    assert.equal(s.mappings.size, 1);
    assert.equal(s.sheet.get(10).A, '9000');
    assert.equal(s.sheet.get(10).B, 'ДХ Новое название');
    assert.equal(s.sheet.get(10)[quantity], 48);
  });

  test(`${file}: frozen and chilled sources sharing an output ID never overwrite each other`, async () => {
    const s = setup(file, method);
    await s.append([frozen, { ...frozen, item_id: 8979, name: chilledName, to_kitchen: 1 }]);
    assert.equal(s.sheet.size, 2);
    assert.equal(s.sheet.get(10).A, '8979');
    assert.equal(s.sheet.get(11).A, '8979');
    assert.equal(s.sheet.get(10)[quantity], 47);
    assert.equal(s.sheet.get(11)[quantity], 8);
  });

  test(`${file}: split/merge with aliases preserves manual columns and old source bindings`, async () => {
    const s = setup(file, method);
    const split = { ...frozen, label_date_excess: '2026-11-04' };
    await s.append([split]);
    s.sheet.get(11).H = 'Принято складом';
    await s.append([frozen]);
    assert.equal(s.sheet.get(10)[quantity], 47);
    assert.equal(s.sheet.get(11)[quantity], 0);
    await s.append([split]);
    assert.equal(s.sheet.size, 2);
    assert.equal(s.sheet.get(11).A, '8979');
    assert.equal(s.sheet.get(11)[quantity], 7);
    assert.equal(s.sheet.get(11).H, 'Принято складом');
  });

  test(`${file}: missing, conflicting and malformed aliases prevent ALL writes`, async () => {
    for (const rows of [
      [header, ['1', 'ДХ Другое', '2']],
      [...library, ['9000', 'ДХ Другое', '12786']],
      [header, ['', '', '12786']],
      [header, ['8979', 'ДХ ЗАМ Неверный аналог', '12786']],
      [],
    ]) {
      const s = setup(file, method);
      s.setLibrary(rows);
      await assert.rejects(s.append([{ ...frozen, item_id: 42, name: 'ДХ Обычная' }, frozen]),
        /соответств|аналог|библиотека/);
      assert.equal(s.writes.length, 0);
      assert.equal(s.mappings.size, 0);
    }
  });

  test(`${file}: unavailable library fails explicitly, zero quantities require no Google read`, async () => {
    const s = setup(file, method);
    s.deny();
    await assert.rejects(s.append([frozen]), /Permission denied/);
    assert.equal(s.writes.length, 0);
    await s.append([{ ...frozen, to_kitchen: 0, to_kitchen_excess: 0 }]);
    assert.equal(s.requests.length, 1);
  });

  test(`${file}: authoritative ID mapping works without ЗАМ in source name; regular IDs unchanged`, async () => {
    const s = setup(file, method);
    await s.append([{ ...frozen, name: 'Название без маркера' },
      { ...frozen, item_id: 42, name: 'ДХ Обычная' }]);
    assert.equal(s.sheet.get(10).A, '8979');
    assert.equal(s.sheet.get(10).B, chilledName);
    assert.equal(s.sheet.get(11).A, '42');
    assert.equal(s.sheet.get(11).B, 'ДХ Обычная');
  });
}

test('storage/control/fact exporters do not import the kitchen-only alias mapper', () => {
  for (const file of ['dh-control-sheet.js', 'facts-sheets.js', '../routes/shifts.js']) {
    const source = fs.readFileSync(path.join(__dirname, '../lib', file), 'utf8');
    assert.doesNotMatch(source, /kitchen-report-identities|prepareKitchenReportRows|reportId|reportName/);
  }
});
