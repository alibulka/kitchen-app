const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const start = source.indexOf('function scheduleNoonTransferSync()');
const end = source.indexOf('\n// Ночная синхронизация', start);
assert.ok(start >= 0 && end > start);
const scheduler = source.slice(start, end);

function loadScheduler(flag, now) {
  const timers = [];
  const calls = { database: 0, google: 0 };
  const env = { GOOGLE_CREDENTIALS_JSON: 'test-only' };
  if (flag !== undefined) env.DH_NOON_TRANSFER_SYNC_ENABLED = flag;
  const context = {
    Date: now ? class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
    } : Date,
    process: { env },
    console: { log() {}, error() {} },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    pool: { query: async (sql, params) => {
      calls.database++;
      calls.lastDate = params[0];
      return { rows: [] };
    } },
    appendToKitchenTransfer: async () => {
      calls.google++;
      return { appended: 0, updated: 0 };
    },
  };
  vm.createContext(context);
  vm.runInContext(scheduler, context);
  return { schedule: context.scheduleNoonTransferSync, timers, calls };
}

for (const now of ['2026-10-17T08:49:00Z', '2026-10-16T22:00:00Z']) {
  test(`12:00 Moscow exports October 15 two days after the work date (${now})`, async () => {
    const { schedule, timers, calls } = loadScheduler('true', now);
    schedule();
    assert.equal(timers[0].delay, Date.parse('2026-10-17T09:00:00Z') - Date.parse(now));
    await timers[0].callback();
    assert.equal(calls.lastDate, '2026-10-15');
  });
}

test('after Moscow noon, the next run is tomorrow at 09:00 UTC', () => {
  const { schedule, timers } = loadScheduler('true', '2026-10-17T09:01:00Z');
  schedule();
  assert.equal(timers[0].delay, 23 * 60 * 60 * 1000 + 59 * 60 * 1000);
});

for (const now of ['2026-10-16T07:35:00Z', '2026-10-16T10:00:00Z']) {
  test(`October 16 is skipped without reading data or writing to Google (${now})`, async () => {
    const { schedule, timers, calls } = loadScheduler('true', now);
    schedule();
    assert.deepEqual(calls, { database: 0, google: 0 });
    assert.equal(timers.length, 1);
    assert.equal(timers[0].delay, Date.parse('2026-10-17T09:00:00Z') - Date.parse(now));
    await timers[0].callback();
    assert.equal(calls.lastDate, '2026-10-15');
  });
}

for (const [now, expected] of [
  ['2026-11-01T08:00:00Z', '2026-10-30'],
  ['2027-01-01T08:00:00Z', '2026-12-30'],
  ['2028-03-01T08:00:00Z', '2028-02-28'],
]) {
  test(`two-calendar-day delay handles month/year boundaries (${now})`, async () => {
    const { schedule, timers, calls } = loadScheduler('true', now);
    schedule();
    assert.equal(timers[0].delay, 60 * 60 * 1000);
    await timers[0].callback();
    assert.equal(calls.lastDate, expected);
  });
}

test('noon export resolves EE and UD names from items, and preserves manual names', async () => {
  const timers = [];
  let exported;
  const context = {
    process: { env: { DH_NOON_TRANSFER_SYNC_ENABLED: 'true', GOOGLE_CREDENTIALS_JSON: 'test-only' } },
    console: { log() {}, error(message, error) { throw new Error(error); } },
    setTimeout: callback => timers.push(callback),
    pool: { query: async sql => {
      if (sql.includes('FROM shift_dh_storage')) {
        assert.match(sql, /LEFT JOIN items i ON i.item_id=d.item_id/);
        return { rows: [
          { item_id: 8979, name: 'ДХ Курица', to_kitchen: 432 },
          { item_id: 11989, name: 'ДХ УД Индейка', to_kitchen: 40, to_kitchen_excess: 4 },
          { item_id: 9004, name: null, to_kitchen: 1 },
        ] };
      }
      assert.match(sql, /SELECT extra_json FROM shifts/);
      return { rows: [{ extra_json: JSON.stringify({ manualDhItems: [{ id: 9004, name: 'ДХ ручная' }] }) }] };
    } },
    appendToKitchenTransfer: async items => {
      exported = items;
      return { appended: 4, updated: 0 };
    },
  };
  vm.createContext(context);
  vm.runInContext(scheduler, context);
  context.scheduleNoonTransferSync();
  await timers[0]();
  assert.deepEqual(Array.from(exported, item => item.name), ['ДХ Курица', 'ДХ УД Индейка', 'ДХ ручная']);
  assert.equal(exported[1].to_kitchen_excess, 4);
});

for (const flag of [undefined, 'false', '', '1', 'TRUE']) {
  test(`noon transfer is paused with flag ${JSON.stringify(flag)}: no timer, database read or Google write`, () => {
    const { schedule, timers, calls } = loadScheduler(flag);
    schedule();
    assert.equal(timers.length, 0);
    assert.deepEqual(calls, { database: 0, google: 0 });
  });
}

test('explicit opt-in retains the scheduler, and pausing stops it from scheduling another day', async () => {
  const env = { DH_NOON_TRANSFER_SYNC_ENABLED: 'true', GOOGLE_CREDENTIALS_JSON: 'test-only' };
  const timers = [];
  let databaseCalls = 0;
  const context = {
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : ['2026-10-17T08:00:00Z'])); }
    },
    process: { env },
    console: { log() {}, error() {} },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    pool: { query: async () => {
      databaseCalls++;
      return { rows: [] };
    } },
    appendToKitchenTransfer: async () => { throw new Error('No data must mean no Google write'); },
  };
  vm.createContext(context);
  vm.runInContext(scheduler, context);
  context.scheduleNoonTransferSync();
  assert.equal(timers.length, 1);
  assert.ok(timers[0].delay > 0 && timers[0].delay <= 24 * 60 * 60 * 1000);
  env.DH_NOON_TRANSFER_SYNC_ENABLED = 'false';
  await timers[0].callback();
  assert.equal(databaseCalls, 1);
  assert.equal(timers.length, 1);
});
