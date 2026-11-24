const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../routes/shifts.js'), 'utf8');
const start = source.indexOf("router.post('/:date',");
const end = source.indexOf('// ДХ / Склад — распределение', start);
function route({ fail = false, unmatched = [] } = {}) {
  let handler;
  const saved = [], exported = [];
  const context = {
    router: { post: (_url, fn) => { handler = fn; } },
    saveShift: async (date, shift) => saved.push({ date, shift }),
    saveDHShiftFacts: async (_pool,date,body)=>saved.push({date,shift:body.shift}),
    pool:{},
    buildShift:async()=>saved.at(-1).shift,
    RE_FACT_KEY: /^(.+)-(\d+)-pl-(\d+)$/,
    process: { env: { GOOGLE_CREDENTIALS_JSON: 'test-only' } },
    console: { log() {}, error() {} },
    writeFactsToControlSheet: async () => ({ ok: true, written: 1 }),
    writeFacts2: async updates => {
      assert.equal(saved.length, 1, 'persist tracker data before export');
      if (fail) throw new Error('Google unavailable');
      exported.push(JSON.parse(JSON.stringify(updates)));
      return { ok: true, written: updates.length - unmatched.length, unmatched };
    },
  };
  vm.runInNewContext(source.slice(start, end), context);
  return {
    saved, exported,
    async post(body) {
      let status = 200, result;
      await handler({ params: { date: '2026-10-15' }, body, app: { get: () => null } }, {
        status(code) { status = code; return this; },
        json(value) { result = value; },
      });
      return { status, result };
    },
  };
}

test('Fact DH export uses only the submitted DH list, selected date, zero and manual facts', async () => {
  const { post, exported } = route();
  const { result } = await post({
    syncControl: true,
    shift: { facts: { 'meat-8981-pl-0': 2067, 'packing-123-pl-0': 999 } },
    dhFacts: [{ item_id: '8981', fact: 2067 }, { item_id: '9358', fact: 0 }, { item_id: '9004', fact: 3 }],
  });
  assert.deepEqual(exported[0], [
    { itemId: '8981', planDate: '2026-10-15', factValue: 2067 },
    { itemId: '9358', planDate: '2026-10-15', factValue: 0 },
    { itemId: '9004', planDate: '2026-10-15', factValue: 3 },
  ]);
  assert.equal(result.dhFactsSync.written, 3);
});

test('manual-only DH shift exports even with no workshop facts', async () => {
  const { post, exported } = route();
  await post({ syncControl: true, shift: { facts: {} }, dhFacts: [{ item_id: '9004', fact: 3 }] });
  assert.equal(exported[0][0].factValue, 3);
});

test('new and carried DH export their displayed plan/name with selected work date', async () => {
  const {post, exported} = route();
  await post({syncControl:true, shift:{facts:{}}, dhFacts:[
    {item_id:'9254', name:'ДХ индейка', plan:200, fact:200},
    {item_id:'9004', name:'ДХ новая', plan:50, fact:55},
  ]});
  assert.deepEqual(exported[0], [
    {itemId:'9254',name:'ДХ индейка',planDate:'2026-10-15',planValue:200,factValue:200},
    {itemId:'9004',name:'ДХ новая',planDate:'2026-10-15',planValue:50,factValue:55},
  ]);
});

test('ordinary workshop save does not write the DH file', async () => {
  const { post, exported } = route();
  await post({ shift: { facts: { 'meat-8981-pl-0': 2067 } } });
  assert.equal(exported.length, 0);
});

test('Sheets failure preserves tracker save and returns a visible export error', async () => {
  const { post, saved } = route({ fail: true });
  const { result } = await post({ syncControl: true, shift: { facts: {} }, dhFacts: [{ item_id: '9004', fact: 3 }] });
  assert.equal(saved.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.dhFactsSync.status, 'error');
  assert.match(result.dhFactsSync.message, /Google unavailable/);
});

for (const dhFacts of [
  [{ item_id: '1', fact: -2 }],
  [{ item_id: '1', fact: '5' }],
  [{ item_id: '1', fact: 2 }, { item_id: '1', fact: 3 }],
  [{ item_id: '1', fact: 2, plan: -1 }],
  [{ item_id: '1', fact: 2, name: '' }],
]) {
  test(`invalid DH facts are rejected before persistence: ${JSON.stringify(dhFacts)}`, async () => {
    const { post, saved, exported } = route();
    assert.equal((await post({ syncControl: true, shift: {}, dhFacts })).status, 400);
    assert.equal(saved.length, 0);
    assert.equal(exported.length, 0);
  });
}

test('nightly production export no longer calls the second file writer', async () => {
  const sync = source.slice(source.indexOf('async function syncFactsToSheet('), source.indexOf('// ─── Маршруты'));
  let first = 0, second = 0;
  const context = {
    pool: { query: async sql => {
      if (sql.includes('SELECT techcard_id')) return { rows: [{ techcard_id: 1 }] };
      if (sql.includes('JOIN techcard_pack_lines')) return { rows: [{ date: '2026-10-15', item_id: '8981', line_idx: 0, qty: 2150 }] };
      if (sql.includes('FROM shift_item_status')) return { rows: [] };
      return { rows: [{ total: 2067 }] };
    } },
    writeFacts: async () => { first++; },
    writeFacts2: async () => { second++; },
  };
  vm.createContext(context);
  vm.runInContext(sync, context);
  await context.syncFactsToSheet('2026-10-15', { 'meat-8981-pl-0': 2067 });
  assert.equal(first, 1);
  assert.equal(second, 0);
});
