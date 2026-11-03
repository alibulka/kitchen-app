const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup(existing = {}, { denied = false, incomplete = false } = {}) {
  const calls = [];
  const context = {
    module: { exports: {} }, require: () => ({}),
    process: { env: { DH_SPREADSHEET_ID: 'test-file' } },
    Buffer, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (options.method === 'POST') return { ok: true, json: async () => ({}) };
      if (denied) return { ok: false, status: 403, json: async () => ({ error: { message: 'Permission denied' } }) };
      const ranges = new URL(url).searchParams.getAll('ranges');
      return { ok: true, json: async () => ({
        valueRanges: incomplete ? [] : ranges.map(range => ({
          range, values: range in existing ? [[existing[range]]] : undefined,
        })),
      }) };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/sheets-utils.js'), 'utf8'), context);
  return { write: context.module.exports.writeCellsToSheet, calls };
}

for (const [title, quantity] of [
  ['Остатки кухни ', 'F'], ['Передача с кухни на СКЛАД', 'G'],
]) {
  const range = cell => `'${title}'!${cell}`;
  const rows = [
    { rowNum: 10, cells: [
      { col: 'A', value: '8979' }, { col: 'B', value: 'Название' },
      { col: 'D', value: '03.11.2026' }, { col: 'E', value: '=D10+180' },
      { col: quantity, value: 47 },
    ] },
    { rowNum: 11, cells: [{ col: quantity, value: 0 }] },
  ];

  test(`${title}: formulas survive in ID/name/quantity/date and retired rows; literals still update`, async () => {
    const s = setup({
      [range('A10')]: '=123', [range('B10')]: '=""',
      [range('E10')]: '=D10+90', [range(`${quantity}10`)]: '=SUM(H10:I10)',
      [range(`${quantity}11`)]: '=7',
    });
    await s.write('test', title, rows, { preserveFormulas: true });
    assert.equal(s.calls.length, 2);
    assert.equal(new URL(s.calls[0].url).searchParams.get('valueRenderOption'), 'FORMULA');
    assert.deepEqual(JSON.parse(s.calls[1].options.body).data,
      [{ range: range('D10'), values: [['03.11.2026']] }]);
  });

  test(`${title}: empty cells and literal values are written, including new expiry formula`, async () => {
    const s = setup({ [range('A10')]: 'old ID', [range(`${quantity}10`)]: 5 });
    await s.write('test', title, rows, { preserveFormulas: true });
    const data = JSON.parse(s.calls[1].options.body).data;
    assert.equal(data.length, 6);
    assert.equal(data.find(cell => cell.range === range('E10')).values[0][0], '=D10+180');
    assert.equal(data.find(cell => cell.range === range(`${quantity}11`)).values[0][0], 0);
  });

  test(`${title}: all-formula batch makes no write request`, async () => {
    const s = setup({ [range('A10')]: '=""' });
    await s.write('test', title, [{ rowNum: 10, cells: [{ col: 'A', value: 8979 }] }],
      { preserveFormulas: true });
    assert.equal(s.calls.length, 1);
  });

  test(`${title}: failed or incomplete formula read prevents every write`, async () => {
    for (const options of [{ denied: true }, { incomplete: true }]) {
      const s = setup({}, options);
      await assert.rejects(s.write('test', title, rows, { preserveFormulas: true }),
        /Permission denied|Неполный ответ/);
      assert.equal(s.calls.length, 1);
    }
  });

  test(`${title}: both append and update opt into protection`, () => {
    const file = quantity === 'F' ? 'kitchen-residues-sheet.js' : 'kitchen-transfer-sheet.js';
    const source = fs.readFileSync(path.join(__dirname, '../lib', file), 'utf8');
    assert.equal((source.match(/preserveFormulas: true/g) || []).length, 2);
  });
}

test('other exporters keep the previous write behavior without extra reads', async () => {
  const s = setup();
  await s.write('test', 'Другой лист', [{ rowNum: 3, cells: [{ col: 'A', value: 123 }] }]);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].options.method, 'POST');
});
