const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup() {
  const calls = { token: 0, writes: [] };
  const utils = {
    sheetRowKey: name => name,
    isoToDDMMYYYY: date => date,
    getAccessToken: async () => { calls.token++; return 'test'; },
    findFirstEmptyRowInColA: async () => 10,
    writeCellsToSheet: async (_token, _sheet, rows) => calls.writes.push(...rows),
  };
  const context = {
    module: { exports: {} },
    require: name => name === './sheets-utils' ? utils :
      name === './kitchen-report-identities' ? { prepareKitchenReportRows: async rows => rows } :
      name === './kitchen-distribution-rows' ? require('../lib/kitchen-distribution-rows') :
        { pool: { query: async () => ({ rows: [] }) } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/kitchen-transfer-sheet.js'), 'utf8'), context);
  return { append: context.module.exports.appendToKitchenTransfer, calls };
}

for (const name of [undefined, null, '', '  ', '11989', ' 11989 ']) {
  test(`missing or numeric name ${JSON.stringify(name)} stops the whole batch before Google writes`, async () => {
    const { append, calls } = setup();
    await assert.rejects(append([
      { item_id: 8979, name: 'ДХ Курица', to_kitchen: 1 },
      { item_id: 11989, name, to_kitchen_excess: 4 },
    ], '2026-10-14'), /Не найдено название позиции ДХ 11989/);
    assert.equal(calls.token, 0);
    assert.equal(calls.writes.length, 0);
  });
}

test('both normal and excess rows get the name in B; ID stays in A', async () => {
  const { append, calls } = setup();
  await append([{ item_id: 11989, name: 'ДХ УД Индейка', to_kitchen: 40, to_kitchen_excess: 4 }], '2026-10-14');
  assert.equal(calls.writes.length, 2);
  for (const row of calls.writes) {
    assert.equal(row.cells.find(c => c.col === 'A').value, '11989');
    assert.equal(row.cells.find(c => c.col === 'B').value, 'ДХ УД Индейка');
  }
});

test('zero quantities without a name do not block export', async () => {
  const { append, calls } = setup();
  await append([{ item_id: 9, to_kitchen: 0 }], '2026-10-14');
  assert.equal(calls.token, 0);
});
