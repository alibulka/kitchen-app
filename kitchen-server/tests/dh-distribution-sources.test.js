const {test} = require('node:test');
const assert = require('node:assert/strict');
const {validateSourceRows,saveSourceRows} = require('../lib/dh-distribution-sources');

const sources = () => [
  {item_id:12,row_key:'12',station_key:'dairy',line_idx:0,has_carryover:false,
    to_kitchen:7,to_kitchen_excess:0,total_fact:7,expected_fact:25,label_date:'2026-11-18'},
  {item_id:12,row_key:'carry-12',station_key:'prev-dairy',line_idx:2,has_carryover:true,
    to_kitchen:9,to_kitchen_excess:0,total_fact:9,expected_fact:50,label_date:'2026-11-18'},
];
const items = [{item_id:12,to_kitchen:16,to_kitchen_excess:0}];

test('source rows validate independently and reject duplicate, negative or mismatched totals',()=>{
  validateSourceRows(sources(),items);
  for(const rows of [
    [...sources(),sources()[0]],
    sources().map((r,i)=>i?{...r,total_fact:-1}:r),
    sources().map((r,i)=>i?{...r,station_key:'dairy'}:r),
  ]) assert.throws(()=>validateSourceRows(rows,items));
  assert.throws(()=>validateSourceRows(sources(),[{...items[0],to_kitchen:99}]));
});

test('source persistence keeps current/carry multi-line facts separate and survives reload and repeat',async()=>{
  const facts = [
    {item:'12',station_key:'dairy',line_idx:0,value:20},
    {item:'12',station_key:'dairy',line_idx:1,value:5},
    {item:'12',station_key:'prev-dairy',line_idx:2,value:50},
    {item:'99',station_key:'meat',line_idx:0,value:999},
  ];
  let extra = {manualDhItems:[{id:9000,fact:3}]};
  const client = {query:async(sql,p)=>{
    if(sql.startsWith('SELECT extra_json')) return {rows:[{extra_json:JSON.stringify(extra)}]};
    if(sql.startsWith('SELECT station_key')) return {rows:facts.filter(r=>r.item===p[1]).map(r=>({...r}))};
    if(sql.startsWith('INSERT INTO shift_facts_n')) {
      const row=facts.find(r=>r.item===p[2]&&r.station_key===p[1]&&r.line_idx===p[3]);
      if(row) row.value=p[4];
      else facts.push({item:p[2],station_key:p[1],line_idx:p[3],value:p[4]});
    } else if(sql.startsWith('UPDATE shifts')) extra=JSON.parse(p[0]);
    else throw new Error('Unexpected query: '+sql);
    return {rows:[]};
  }};
  await saveSourceRows(client,'2026-11-18',sources());
  assert.deepEqual(facts.map(r=>r.value),[2,5,9,999]);
  assert.deepEqual(extra.dhDistributionRows,sources());
  assert.equal(extra.manualDhItems[0].fact,3);
  await saveSourceRows(client,'2026-11-18',extra.dhDistributionRows.map(row=>({...row,expected_fact:row.total_fact})));
  assert.deepEqual(facts.map(r=>r.value),[2,5,9,999]);
  const changed=sources();
  changed[0].expected_fact=7;
  changed[1].expected_fact=9;
  changed[1].to_kitchen=19;
  changed[1].total_fact=19;
  await saveSourceRows(client,'2026-11-18',changed);
  assert.deepEqual(facts.map(r=>r.value),[2,5,19,999]);
});
