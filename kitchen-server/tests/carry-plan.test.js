const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createCarryPlanResolver} = require('../lib/carry-plan');

function database({complete=false, currentPlan=900, repeatFact=10, override=null} = {}) {
  const line = qty => ({item_id:'12',line_idx:0,qty,volume:'40 г',pack_name:'Банка'});
  const status = (station, done=0) => ({
    station_key:station+'-12-pl',item_id:'0',done,skip_reason:'no_time',skip_at:'2026-11-17T12:00:00Z',
  });
  const days = {
    '2026-11-16':{tc:1,statuses:[status('dairy')],facts:[]},
    '2026-11-17':{tc:2,statuses:[status('prev-dairy',complete?1:0)],facts:[
      {station_key:'prev-dairy',item_id:'12',line_idx:0,value:repeatFact},
    ]},
    '2026-11-18':{tc:3,statuses:[status('prev-dairy')],facts:[
      {station_key:'prev-dairy',item_id:'12',line_idx:0,value:4},
    ]},
    '2026-11-19':{tc:null,statuses:[],facts:[]},
  };
  const calls = [];
  const pool = {query:async(sql,p=[])=>{
    calls.push({sql,params:p});
    const day = days[p[0]];
    if (/FROM shifts WHERE/.test(sql)) return {rows:day?[{date:p[0],techcard_id:day.tc,extra_json:'{}'}]:[]};
    if (/FROM shift_item_status/.test(sql)) return {rows:day?.statuses||[]};
    if (/FROM shift_facts_n/.test(sql)) return {rows:day?.facts||[]};
    if (/FROM shift_pack_lines/.test(sql)) return {rows:override && p[0]==='2026-11-16'
      ? [{item_id:'12',lines_json:JSON.stringify([{qty:override,volume:'40 г',packName:'Банка'}])}] : []};
    if (/FROM techcard_pack_lines/.test(sql)) return {rows:p[0]===1?[line(20)]:[line(currentPlan)]};
    if (/FROM items WHERE/.test(sql)) return {rows:[{item_id:'12',name:'ДХ Соус'}]};
    if (/FROM shift_item_employees|FROM shift_station_start|FROM station_config/.test(sql)) return {rows:[]};
    throw new Error('Unexpected query: '+sql);
  }};
  return {pool,calls,days};
}

test('repeat carry plan is incoming 20, not the new techcard plan of 900',async()=>{
  const {pool,calls}=database();
  const resolve=createCarryPlanResolver(pool);
  assert.equal((await resolve('2026-11-17','prev-dairy','12',0)).qty,20);
  const count=calls.length;
  await resolve('2026-11-17','prev-dairy','12',0);
  assert.equal(calls.length,count,'same request reuses its data');
  assert.ok(calls.every(c=>c.sql.trim().startsWith('SELECT')));
});

test('successive days reduce the debt 20 → 10 → 6 and retain the original date',async()=>{
  const {pool}=database();
  const resolve=createCarryPlanResolver(pool);
  const second=await resolve('2026-11-18','prev-dairy','12',0);
  assert.equal(second.qty,10);
  assert.equal(second.originDate,'2026-11-16');
  assert.equal((await resolve('2026-11-19','prev-dairy','12',0)).qty,6);
});

test('source shift packing overrides take priority over its techcard',async()=>{
  const {pool}=database({override:30});
  assert.equal((await createCarryPlanResolver(pool)('2026-11-17','prev-dairy','12',0)).qty,30);
});

async function shift(date,options,dhStorage=true) {
  const db=database(options);
  const source=fs.readFileSync(path.join(__dirname,'../routes/shifts.js'),'utf8');
  const context=vm.createContext({pool:db.pool,createCarryPlanResolver,
    getPrevDate:date=>new Date(Date.parse(date+'T12:00:00Z')-86400000).toISOString().slice(0,10)});
  vm.runInContext(source.slice(source.indexOf('async function buildShift('),source.indexOf('// ─── Запись смены')),context);
  return JSON.parse(JSON.stringify(await context.buildShift(date,{dhStorage})));
}

test('API carry on the 18th identifies the 17th shift and shows 20 minus 10, not 900 minus 10',async()=>{
  const result=await shift('2026-11-18');
  const [carry]=result.prevSkips;
  assert.equal(carry.stationKey,'dairy');
  assert.equal(carry.sourceStationKey,'prev-dairy');
  assert.equal(carry.sourceDate,'2026-11-17');
  assert.equal(carry.originDate,'2026-11-16');
  assert.equal(carry.planQty,20);
  assert.equal(carry.yesterdayFact,10);
  assert.equal(carry.planQty-carry.yesterdayFact,10);
  assert.equal(carry.packName,'Банка');
});

test('completed incoming debt does not create a new carry even with a larger current plan',async()=>{
  const result=await shift('2026-11-18',{complete:true,repeatFact:20});
  assert.deepEqual(result.prevSkips,[]);
});

test('ordinary shift reading retains previous carry behavior outside DH/storage',async()=>{
  const result=await shift('2026-11-18',{},false);
  assert.equal(result.prevSkips[0].stationKey,'prev-dairy');
  assert.equal(result.prevSkips[0].planQty,900);
});
