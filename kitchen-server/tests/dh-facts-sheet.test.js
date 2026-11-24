const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../lib/facts-sheets.js'), 'utf8');
function writer({ enabled = true, rows = [], fail = false, failAppend = false } = {}) {
  const writes = [];
  const context = {
    require, Buffer,
    process: { env: { FACTS_SHEETS_ENABLED: String(enabled) } },
    module: { exports: {} },
    console: { log() {}, warn() {} },
    httpCall: async (method, host, url, token, body) => {
      assert.equal(host, 'sheets.googleapis.com');
      assert.match(url, /\/1Ru1gXNP-1eN31FWTtwJI6E57ccHhh1XkdDe9Llq9bqU\//);
      if (fail) throw new Error('Google unavailable');
      if (method === 'GET') return { values: rows };
      if (url.includes(':append') && failAppend) throw new Error('Append failed');
      writes.push(JSON.parse(body));
      if (url.includes(':append')) rows.push(...JSON.parse(body).values);
      return {};
    },
  };
  vm.createContext(context);
  vm.runInContext(source + `
    getAccessToken = async () => 'test';
    getCreds = () => ({});
    httpsReq = (...args) => httpCall(...args);
  `, context);
  return { write: context.module.exports.writeFacts2, writes };
}
const header = ['ID', 'Название', 'Дата работ', 'План', 'Факт'];

test('DH export matches ID and exact selected work date, changes E only and retains zero', async () => {
  const { write, writes } = writer({ rows: [header,
    ['8981', 'ДХ фарш', '2026-10-14', 50, 45],
    ['8981', 'ДХ фарш', '2026-10-15', 2150, 0],
    ['9358', 'ДХ фарш', '2026-10-15', 10, 10],
  ] });
  const result = await write([
    { itemId: '8981', planDate: '2026-10-15', factValue: 2067 },
    { itemId: '9358', planDate: '2026-10-15', factValue: 0 },
    { itemId: '99999', planDate: '2026-10-15', factValue: 5 },
  ]);
  assert.equal(result.written, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(result.unmatched)), [{ itemId: '99999', planDate: '2026-10-15' }]);
  assert.deepEqual(writes, [{ valueInputOption: 'RAW', data: [
    { range: 'Лист1!E3', values: [[2067]] },
    { range: 'Лист1!E4', values: [[0]] },
  ] }]);
});

test('repeated DH save replaces the same cells instead of appending or accumulating', async () => {
  const { write, writes } = writer({ rows: [header, ['9254', 'ДХ', '2026-10-15', 700, 0]] });
  await write([{ itemId: '9254', planDate: '2026-10-15', factValue: 700 }]);
  await write([{ itemId: '9254', planDate: '2026-10-15', factValue: 650 }]);
  assert.equal(writes[0].data[0].range, writes[1].data[0].range);
  assert.equal(writes[1].data[0].values[0][0], 650);
});

test('no matching date reports missing rows without creating rows', async () => {
  const { write, writes } = writer({ rows: [header, ['9254', 'ДХ', '2026-10-14']] });
  const result = await write([{ itemId: '9254', planDate: '2026-10-15', factValue: 700 }]);
  assert.equal(result.written, 0);
  assert.equal(result.unmatched.length, 1);
  assert.equal(writes.length, 0);
});

test('disabled environment explicitly reports that no export occurred', async () => {
  const { write, writes } = writer({ enabled: false });
  assert.equal((await write([{ itemId: '9254', planDate: '2026-10-15', factValue: 700 }])).status, 'disabled');
  assert.equal(writes.length, 0);
});

test('Google failure propagates so the UI cannot report success', async () => {
  const { write } = writer({ fail: true });
  await assert.rejects(write([{ itemId: '9254', planDate: '2026-10-15', factValue: 700 }]), /Google unavailable/);
});

test('carryover appends only today remaining plan and fact, preserving yesterday', async () => {
  const rows = [header, ['9254', 'ДХ индейка', '2026-11-18', 600, 400]];
  const {write, writes} = writer({rows});
  const result = await write([{itemId:'9254', name:'ДХ индейка',
    planDate:'2026-11-19', planValue:200, factValue:200}]);
  assert.equal(result.appended, 1);
  assert.deepEqual(writes, [{values:[['9254', 'ДХ индейка', '2026-11-19', 200, 200]]}]);
  assert.deepEqual(rows[1], ['9254', 'ДХ индейка', '2026-11-18', 600, 400]);
  await write([{itemId:'9254', name:'ДХ индейка',
    planDate:'2026-11-19', planValue:200, factValue:190}]);
  assert.equal(rows.length, 3, 'repeat save must not append again');
  assert.deepEqual(writes[1].data, [{range:'Лист1!E3', values:[[190]]}]);
});

test('new manual item and planned plus carryover rows export ID/name/date/combined plan/fact', async () => {
  const {write, writes} = writer({rows:[header]});
  await write([
    {itemId:'1', name:'ДХ индейка', planDate:'2026-11-19', planValue:200, factValue:180},
    {itemId:'1', name:'ДХ индейка', planDate:'2026-11-19', planValue:600, factValue:590},
    {itemId:'2', name:'ДХ новая', planDate:'2026-11-19', planValue:50, factValue:55},
    {itemId:'3', name:'ДХ не выполнена', planDate:'2026-11-19', planValue:50, factValue:0},
  ]);
  assert.deepEqual(writes[0].values, [
    ['1','ДХ индейка','2026-11-19',800,770],
    ['2','ДХ новая','2026-11-19',50,55],
  ]);
});

test('parallel saves do not append duplicate rows', async () => {
  const rows = [header];
  const {write, writes} = writer({rows});
  const update = [{itemId:'1',name:'ДХ',planDate:'2026-11-19',planValue:200,factValue:200}];
  await Promise.all([write(update),write(update)]);
  assert.equal(rows.length, 2);
  assert.equal(writes.filter(body=>body.values).length, 1);
});

test('append failure is visible and does not poison the save queue', async () => {
  const {write} = writer({rows:[header],failAppend:true});
  const update = [{itemId:'1',name:'ДХ',planDate:'2026-11-19',planValue:200,factValue:200}];
  await assert.rejects(write(update), /Append failed/);
  await assert.rejects(write(update), /Append failed/);
});
