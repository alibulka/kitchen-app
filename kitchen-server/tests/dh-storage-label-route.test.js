const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {validateSourceRows} = require('../lib/dh-distribution-sources');

const sourceRows = [
  {row_key:'12',item_id:12,name:'ДХ Соус',station_key:'dairy',line_idx:0,
    to_kitchen:20,to_kitchen_excess:0,total_fact:20,label_date:'2026-11-18'},
  {row_key:'carry-12',has_carryover:true,item_id:12,name:'ДХ Соус',station_key:'prev-dairy',line_idx:0,
    to_kitchen:40,to_kitchen_excess:0,total_fact:40,label_date:'2026-11-17'},
];
const items = [{item_id:12,name:'ДХ Соус',station_key:null,
  to_kitchen:60,to_kitchen_excess:0,total_fact:60,label_date:'2026-11-18'}];

function route({fail=false}={}) {
  let post, extra={}, reply, status=200;
  const residues=[],control=[];
  const query=async(sql)=>{
    if (sql.startsWith('SELECT extra_json')) return {rows:[{extra_json:JSON.stringify(extra)}]};
    if (sql.includes('FROM shift_dh_storage')) return {rows:items};
    if (sql.includes('FROM shift_dh_sheet_rows')) return {rows:[
      {item_id:12,is_excess:0,sheet_name:'Остатки кухни '},
      {item_id:12,is_excess:0,sheet_name:'Передача с кухни на СКЛАД'},
    ]};
    return {rows:[]};
  };
  const context=vm.createContext({
    router:{post:(_path,handler)=>{post=handler;}},
    pool:{query,withTransaction:async callback=>callback({query})},
    validateSourceRows,
    saveSourceRows:async(_client,_date,rows)=>{extra.dhDistributionRows=rows;},
    sheetRowKey:name=>name,
    process:{env:{GOOGLE_CREDENTIALS_JSON:'test-only'}},
    console:{log(){},error(){}},
    writeFactsToControlSheet:async(date,items)=>{control.push({date,items});return {written:1};},
    appendToKitchenResidues:async(rows,date,options)=>{
      residues.push({rows,date,options});
      if(fail) throw new Error('Google unavailable');
      return {appended:2,updated:0};
    },
  });
  const source=fs.readFileSync(path.join(__dirname,'../routes/shifts.js'),'utf8');
  vm.runInContext(source.slice(source.indexOf("router.post('/:date/dh-storage'"),source.indexOf('module.exports = router;')),context);
  return {
    save:async(body={items,sourceRows})=>{
      const res={headersSent:false,status:n=>{status=n;return res;},json:body=>{reply=body;}};
      await post({params:{date:'2026-11-18'},body},res);
      return {status,reply};
    },residues,control,extra:()=>extra,
  };
}

test('save exports both label dates but control gets one item total; unchanged saves can retry safely',async()=>{
  const s=route();
  for(let i=0;i<2;i++) {
    const {status,reply}=await s.save();
    assert.equal(status,200);
    assert.equal(reply.ok,true);
    assert.deepEqual(s.residues[i].rows,sourceRows);
    assert.equal(s.residues[i].options.sourceMode,true);
    assert.equal(s.control[i].items.length,1);
    assert.equal(s.control[i].items[0].fact,60);
  }
  const changedDates=sourceRows.map(r=>r.row_key==='carry-12'?{...r,label_date:'2026-11-16'}:r);
  await s.save({items,sourceRows:changedDates});
  assert.equal(s.residues[2].rows[1].label_date,'2026-11-16');
  assert.equal(s.extra().dhDistributionRows[1].label_date,'2026-11-16');
});

test('Google failure keeps saved label dates and reports export error for retry',async()=>{
  const s=route({fail:true});
  const {reply}=await s.save();
  assert.equal(reply.ok,true);
  assert.equal(reply.residuesSync.status,'error');
  assert.deepEqual(s.extra().dhDistributionRows,sourceRows);
});

test('an invalid label date is rejected before any export',async()=>{
  const s=route();
  const result=await s.save({items,sourceRows:sourceRows.map(r=>({...r,label_date:'2026-02-31'}))});
  assert.equal(result.status,400);
  assert.equal(s.residues.length,0);
  assert.equal(s.control.length,0);
});
