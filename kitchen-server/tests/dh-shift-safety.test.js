const {test} = require('node:test');
const assert = require('node:assert/strict');
const {saveDHShiftFacts} = require('../lib/dh-shift-facts');
const {saveSourceRows} = require('../lib/dh-distribution-sources');

const clone = value => JSON.parse(JSON.stringify(value));
function database() {
  let state = {
    shifts:{
      '2026-11-17':{techcard_id:40,ud_techcard_id:41,extra_json:'{"manualDhItems":[]}'},
      '2026-11-18':{techcard_id:50,ud_techcard_id:51,extra_json:JSON.stringify({
        manualDhItems:[],dhLabelSheetRows:[{sheetKey:'kitchen',itemId:'12',labelKey:'2026-11-17',rowNum:15}],
      })},
    },
    facts:[
      {date:'2026-11-17',station_key:'dairy',item_id:'12',line_idx:0,value:100},
      {date:'2026-11-18',station_key:'dairy',item_id:'12',line_idx:0,value:5},
      {date:'2026-11-18',station_key:'prev-dairy',item_id:'12',line_idx:2,value:10},
      {date:'2026-11-18',station_key:'meat',item_id:'99',line_idx:0,value:444},
    ],
    statuses:[{date:'2026-11-18',station:'dairy',done:1,skip_reason:'no_time'}],
    employees:[{date:'2026-11-18',employee:'worker',station:'dairy'}],
    techcards:[{id:50,items:{12:[{qty:20}]}}],
  };
  const sql=[];
  const client={query:async(query,p)=>{
    sql.push(query);
    if(query.startsWith('SELECT extra_json')) return {rows:state.shifts[p[0]]?[clone(state.shifts[p[0]])]:[]};
    if(query.startsWith('SELECT station_key')) return {rows:clone(state.facts.filter(r=>r.date===p[0]&&
      (p.length<2||r.item_id===p[1])))};
    if(query.startsWith('INSERT INTO shift_facts_n')) {
      let row=state.facts.find(r=>r.date===p[0]&&r.station_key===p[1]&&r.item_id===p[2]&&r.line_idx===p[3]);
      if(row) row.value=p[4];
      else state.facts.push({date:p[0],station_key:p[1],item_id:p[2],line_idx:p[3],value:p[4]});
    } else if(query.startsWith('UPDATE shifts SET extra_json')) state.shifts[p[1]].extra_json=p[0];
    else throw new Error('Out-of-scope write/query: '+query);
    return {rows:[]};
  }};
  const pool={withTransaction:async callback=>{
    const before=clone(state);
    try{return await callback(client);}
    catch(error){state=before;throw error;}
  }};
  return {pool,client,sql,state:()=>clone(state)};
}
function body() {
  return {
    shift:{techcardId:50,udTechcardId:51,
      // These stale/unrelated fields must not be replayed.
      doneFlags:{'dairy-12-pl-0':false},doneBy:{},
      facts:{'dairy-12-pl-0':7,'prev-dairy-12-pl-2':10,'meat-99-pl-0':1},manualDhItems:[]},
    expectedFacts:{'dairy-12-pl-0':5,'prev-dairy-12-pl-2':10,'meat-99-pl-0':1},
    expectedManualDhItems:[],
    dhFacts:[{item_id:'12',fact:17}],syncControl:true,
  };
}

test('DH fact save changes only its target facts; historical shifts, other facts, techcards and marks stay intact',async()=>{
  const db=database(),before=db.state();
  await saveDHShiftFacts(db.pool,'2026-11-18',body());
  const after=db.state();
  assert.equal(after.facts[1].value,7);
  after.facts[1].value=before.facts[1].value;
  assert.deepEqual(after,before);
  assert.equal(db.sql.filter(q=>q.startsWith('INSERT')).length,1);
});

test('stale DH facts are rejected without changing any data',async()=>{
  const db=database(),before=db.state(),request=body();
  request.expectedFacts['dairy-12-pl-0']=3;
  await assert.rejects(saveDHShiftFacts(db.pool,'2026-11-18',request),{status:409});
  assert.deepEqual(db.state(),before);
});

test('a changed techcard causes a conflict rather than reapplying an old techcard',async()=>{
  const db=database(),before=db.state(),request=body();
  request.shift.techcardId=49;
  await assert.rejects(saveDHShiftFacts(db.pool,'2026-11-18',request),{status:409});
  assert.deepEqual(db.state(),before);
});

test('old forms lacking baseline facts cannot overwrite a shift',async()=>{
  const db=database(),before=db.state(),request=body();
  delete request.expectedFacts;
  await assert.rejects(saveDHShiftFacts(db.pool,'2026-11-18',request),{status:409});
  assert.deepEqual(db.state(),before);
});

test('adding a manual DH item writes only manual metadata and preserves Google row bindings',async()=>{
  const db=database(),before=db.state(),request=body();
  request.dhManualOnly=true;
  delete request.dhFacts;
  request.shift.manualDhItems=[{uid:'manual',name:'ДХ Ручная',plan:3,fact:2}];
  await saveDHShiftFacts(db.pool,'2026-11-18',request);
  const after=db.state();
  assert.deepEqual(after.facts,before.facts);
  assert.equal(after.shifts['2026-11-18'].techcard_id,50);
  const extra=JSON.parse(after.shifts['2026-11-18'].extra_json);
  assert.equal(extra.manualDhItems[0].fact,2);
  assert.deepEqual(extra.dhLabelSheetRows,JSON.parse(before.shifts['2026-11-18'].extra_json).dhLabelSheetRows);
});

test('changing only a label date leaves every saved shift fact untouched',async()=>{
  const db=database(),before=db.state();
  const rows=[
    {item_id:12,row_key:'12',station_key:'dairy',line_idx:0,total_fact:5,expected_fact:5,label_date:'2026-11-18'},
    {item_id:12,row_key:'carry-12',station_key:'prev-dairy',line_idx:2,has_carryover:true,
      total_fact:10,expected_fact:10,label_date:'2026-11-17'},
  ];
  await db.pool.withTransaction(client=>saveSourceRows(client,'2026-11-18',rows));
  assert.deepEqual(db.state().facts,before.facts);
  assert.equal(db.sql.filter(q=>q.startsWith('INSERT')).length,0);
});

test('a distribution conflict rolls back earlier writes in the same save',async()=>{
  const db=database(),before=db.state();
  const rows=[
    {item_id:12,station_key:'dairy',line_idx:0,total_fact:8,expected_fact:5},
    {item_id:12,station_key:'prev-dairy',line_idx:2,has_carryover:true,total_fact:4,expected_fact:9},
  ];
  await assert.rejects(db.pool.withTransaction(client=>saveSourceRows(client,'2026-11-18',rows)),{status:409});
  assert.deepEqual(db.state(),before);
});
