const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const routes = fs.readFileSync(path.join(__dirname, '../routes/shifts.js'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const postStart = routes.indexOf("router.post('/:date'");
const nextGetRoute = routes.indexOf('\nrouter.get(', postStart);
const postSource = routes.slice(postStart, nextGetRoute < 0 ? routes.indexOf('\nmodule.exports') : nextGetRoute);
const timerSource = server.slice(server.indexOf('function scheduleNightlySync()'), server.indexOf('\ninitDb()'));

test('ordinary shift saves persist immediately and broadcast, without any Google Sheets synchronization', async () => {
  let handler;
  const saves = [];
  const broadcasts = [];
  let sheetCalls = 0;
  const context = {
    router: { post: (_path, callback) => { handler = callback; } },
    saveShift: async (date, shift) => saves.push({ date, shift }),
    syncFactsToSheet: () => { sheetCalls++; },
    writeFacts: () => { sheetCalls++; },
    writeFactsToControlSheet: () => { sheetCalls++; },
    process: { env: {} },
    console,
  };
  vm.runInNewContext(postSource, context);
  const date = '2026-10-06';
  for (const value of [5, 7, 0]) {
    const shift = { date, techcardId: 10, doneFlags: { 'meat-13018': true }, facts: { 'meat-13018-pl-0': value } };
    let response;
    await handler({
      params: { date }, body: { shift, clientId: 'tablet-1' },
      app: { get: () => ({ clients: [
        { readyState: 1, send: payload => broadcasts.push(JSON.parse(payload)) },
        { readyState: 0, send: () => { throw new Error('Disconnected client must be skipped'); } },
      ] }) },
    }, { json: body => { response = body; }, status: () => { throw new Error('Save must succeed'); } });
    assert.equal(response.ok, true);
    assert.equal(saves.at(-1).shift, shift);
    assert.equal(saves.at(-1).date, date);
    assert.equal(broadcasts.at(-1).shift.facts['meat-13018-pl-0'], value);
    assert.equal(broadcasts.at(-1).clientId, 'tablet-1');
  }
  assert.equal(saves.length, 3);
  assert.equal(broadcasts.length, 3);
  assert.equal(sheetCalls, 0);
});

test('explicit DH save exports Control facts without triggering the nightly production export', async () => {
  let handler;
  const exports = [];
  let saved = false;
  const context = {
    router: { post: (_path, callback) => { handler = callback; } },
    saveShift: async () => { saved = true; },
    syncFactsToSheet: () => { throw new Error('Production export must remain nightly'); },
    writeFacts: () => { throw new Error('Production export must remain nightly'); },
    writeFactsToControlSheet: async (date, items) => { exports.push({ date, items }); },
    RE_FACT_KEY: /^(.+)-(\d+)-pl-(\d+)$/,
    process: { env: { GOOGLE_CREDENTIALS_JSON: 'test-only' } },
    console: { log() {}, error(message) { throw new Error(message); } },
  };
  vm.runInNewContext(postSource, context);
  const date = '2026-10-12';
  let response;
  await handler({
    params: { date },
    body: {
      syncControl: true,
      shift: {
        facts: { 'meat-13018-pl-0': 5, 'meat-13018-pl-1': 7 },
        manualDhItems: [{ uid: 'manual-1', fact: 3, plan: 4 }],
      },
    },
    app: { get: () => null },
  }, { json: body => { response = body; }, status: () => { throw new Error('DH save must succeed'); } });
  assert.equal(saved, true);
  assert.equal(response.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(exports)), [{
    date,
    items: [
      { item_id: '13018', fact: 12, isManual: false },
      { item_id: 'manual-1', fact: 3, plan: 4, isManual: true },
    ],
  }]);
});

function nightly({ hasShift = true, fail = false, now = '2026-10-06T12:00:00Z' } = {}) {
  let clock = new Date(now).getTime();
  let facts = [];
  const timers = [];
  const reads = [];
  const syncs = [];
  const errors = [];
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
    setHours() { throw new Error('Schedule must not depend on server-local time'); }
    setDate() { throw new Error('Schedule must not depend on server-local time'); }
  }
  const context = {
    Date: ClockDate,
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    pool: { query: async (sql, params) => {
      reads.push({ sql, date: params[0] });
      if (sql.includes('FROM shifts')) return { rows: hasShift ? [{ date: params[0] }] : [] };
      assert.match(sql, /FROM shift_facts_n WHERE shift_date=\$1/);
      return { rows: facts };
    } },
    require: name => {
      assert.equal(name, './routes/shifts');
      return { syncFactsToSheet: async (date, values) => {
        syncs.push({ date, facts: JSON.parse(JSON.stringify(values)) });
        if (fail) throw new Error('Sheets unavailable');
      } };
    },
    console: { log: () => {}, error: (...args) => errors.push(args) },
  };
  vm.createContext(context);
  vm.runInContext(timerSource, context);
  context.scheduleNightlySync();
  return {
    timers, reads, syncs, errors,
    setFacts: rows => { facts = rows; },
    run: async (lateBy = 0) => {
      const timer = timers.shift();
      const moscowDay = new Date(clock + 3 * 3600000).toISOString().slice(0, 10);
      const expected = new Date(`${moscowDay}T20:40:00Z`);
      if (expected.getTime() <= clock) expected.setUTCDate(expected.getUTCDate() + 1);
      assert.equal(timer.delay, expected.getTime() - clock, 'Run at 23:40 Moscow regardless of server timezone');
      clock += timer.delay + lateBy;
      await timer.callback();
      return expected.toISOString().slice(0, 10);
    },
  };
}

test('the 23:40 Moscow job reads the latest persisted facts only when it fires, retaining zero, null and line keys', async () => {
  const job = nightly();
  assert.equal(job.reads.length, 0);
  assert.equal(job.syncs.length, 0);
  job.setFacts([
    { station_key: 'meat', item_id: '13018', line_idx: 0, value: 45 },
    { station_key: 'fish', item_id: '13002', line_idx: 1, value: 0 },
    { station_key: 'fish', item_id: '12956', line_idx: 0, value: null },
  ]);
  const date = await job.run();
  assert.deepEqual(job.syncs, [{ date, facts: {
    'meat-13018-pl-0': 45, 'fish-13002-pl-1': 0, 'fish-12956-pl-0': null,
  } }]);
  assert.equal(job.reads.length, 2);
  assert.ok(job.reads.every(read => read.date === date));
  assert.equal(job.timers.length, 1);
  assert.equal(job.timers[0].delay, 86400000);
  assert.equal(job.errors.length, 0);
});

test('a day without a shift does not export any facts and schedules the next night', async () => {
  const job = nightly({ hasShift: false });
  await job.run();
  assert.equal(job.syncs.length, 0);
  assert.equal(job.reads.length, 1);
  assert.equal(job.timers.length, 1);
});

test('a nightly export failure is logged and does not prevent scheduling the next night', async () => {
  const job = nightly({ fail: true });
  await job.run();
  assert.equal(job.syncs.length, 1);
  assert.equal(job.errors.length, 1);
  assert.equal(job.timers.length, 1);
});

for (const [now, nextRun, workDate] of [
  ['2026-10-28T20:39:59Z', '2026-10-28T20:40:00Z', '2026-10-28'],
  ['2026-10-28T20:40:00Z', '2026-10-29T20:40:00Z', '2026-10-29'],
  ['2026-10-28T20:41:00Z', '2026-10-29T20:40:00Z', '2026-10-29'],
  ['2026-10-28T21:30:00Z', '2026-10-29T20:40:00Z', '2026-10-29'],
  ['2026-10-31T22:00:00Z', '2026-11-01T20:40:00Z', '2026-11-01'],
  ['2026-12-31T21:30:00Z', '2027-01-01T20:40:00Z', '2027-01-01'],
]) {
  test(`23:40 Moscow schedule from ${now} uses correct work date`, async () => {
    const job = nightly({ now });
    assert.equal(job.timers[0].delay, Date.parse(nextRun) - Date.parse(now));
    await job.run();
    assert.equal(job.syncs[0].date, workDate);
  });
}

test('a callback delayed past Moscow and UTC midnight still exports the intended work date', async () => {
  const job = nightly({ now: '2026-10-28T19:00:00Z' });
  await job.run(5 * 3600000);
  assert.equal(job.syncs[0].date, '2026-10-28');
});
