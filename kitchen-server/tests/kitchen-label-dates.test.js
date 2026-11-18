const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {sourceLabelRows} = require('../lib/kitchen-distribution-rows');

const rows = () => [
  {row_key:'990002', item_id:990002, name:'ДХ Сливочный соус', to_kitchen:20,
    to_kitchen_excess:0, label_date:'2026-11-18', label_date_excess:null},
  {row_key:'carry-990002', item_id:990002, name:'ДХ Сливочный соус', to_kitchen:40,
    to_kitchen_excess:0, label_date:'2026-11-17', label_date_excess:null},
];

function setup(file, method, quantity) {
  const sheet = new Map(), writes = [], legacy = [];
  let extra = {manualDhItems:[{id:777,fact:3}],dhDistributionRows:rows()};
  let failAt = Infinity;
  const utils = {
    sheetRowKey:name=>'spreadsheet:'+name,
    getAccessToken:async ()=>'test',
    findFirstEmptyRowInColA:async ()=>Math.max(9,...sheet.keys())+1,
    writeCellsToSheet:async (_token,title,updates,options)=>{
      assert.equal(options.preserveFormulas,true);
      if (writes.length+1 === failAt) throw new Error('Google unavailable');
      writes.push({title,updates});
      for (const update of updates) {
        const cells = sheet.get(update.rowNum) || {};
        for (const cell of update.cells) {
          if (typeof cells[cell.col] !== 'string' || !cells[cell.col].startsWith('=')) cells[cell.col]=cell.value;
        }
        sheet.set(update.rowNum,cells);
      }
    },
  };
  const pool = {query:async(sql,params)=>{
    if (sql.startsWith('SELECT extra_json')) return {rows:[{extra_json:JSON.stringify(extra)}]};
    if (sql.startsWith('SELECT item_id,is_excess,row_num')) return {rows:legacy};
    if (sql.startsWith('UPDATE shifts')) {extra=JSON.parse(params[0]);return {rows:[]};}
    throw new Error('Unexpected query: '+sql);
  }};
  const context = {module:{exports:{}},require:name=>{
    if(name==='./sheets-utils') return utils;
    if(name==='../db') return {pool};
    if(name==='./kitchen-report-identities') return {prepareKitchenReportRows:async rows=>rows};
    if(name==='./kitchen-distribution-rows') return require('../lib/kitchen-distribution-rows');
    throw new Error('Unexpected dependency: '+name);
  }};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../lib',file),'utf8'),context);
  return {
    append:items=>context.module.exports[method](items,'2026-11-18',{sourceMode:true}),
    sheet,writes,legacy,metadata:()=>extra,
    failNext:()=>{failAt=writes.length+1;},recover:()=>{failAt=Infinity;},
    failSecond:()=>{failAt=2;},
    active:()=>[...sheet.values()].filter(r=>r[quantity]>0).map(r=>[r.D,r[quantity]]),
  };
}

test('batch key is source ID plus selected date across all main/excess/plan/carry rows',()=>{
  const input=rows();
  input[0].to_kitchen_excess=5;
  input[0].label_date_excess='2026-11-18';
  input[1].to_kitchen_excess=7;
  input[1].label_date_excess='2026-11-18';
  assert.deepEqual(sourceLabelRows(input).map(r=>[r.date,r.qty]),[['18.11.2026',32],['17.11.2026',40]]);
  const undated=rows().map(r=>({...r,label_date:null}));
  assert.equal(sourceLabelRows(undated).length,2);
  assert.equal(sourceLabelRows([...rows(),{...rows()[0],item_id:123}]).length,3);
});

for(const [file,method,quantity] of [
  ['kitchen-residues-sheet.js','appendToKitchenResidues','F'],
  ['kitchen-transfer-sheet.js','appendToKitchenTransfer','G'],
]) {
  test(`${file}: November 17 carry and November 18 plan create two rows; retries replace quantities`,async()=>{
    const s=setup(file,method,quantity);
    const input=rows(),before=JSON.stringify(input);
    await s.append(input);
    assert.deepEqual(s.active(),[['18.11.2026',20],['17.11.2026',40]]);
    await s.append(input);
    assert.equal(s.sheet.size,2);
    assert.equal(s.metadata().dhLabelSheetRows.length,2);
    assert.equal(s.metadata().manualDhItems[0].fact,3);
    assert.equal(JSON.stringify(input),before);
    input[1].to_kitchen=30;
    await s.append(input);
    assert.deepEqual(s.active(),[['18.11.2026',20],['17.11.2026',30]]);
  });

  test(`${file}: split → merge → split reuses date bindings and preserves manual marks and formulas`,async()=>{
    const s=setup(file,method,quantity);
    await s.append(rows());
    s.sheet.get(11).H='Принял склад';
    s.sheet.get(11).C='Ручная запись';
    s.sheet.get(11).E='=D11+90';
    const merged=rows().map(r=>({...r,label_date:'2026-11-18'}));
    await s.append(merged);
    assert.deepEqual(s.active(),[['18.11.2026',60]]);
    assert.equal(s.sheet.get(11)[quantity],0);
    assert.deepEqual(s.writes.at(-1).updates.find(r=>r.rowNum===11).cells,[{col:quantity,value:0}]);
    await s.append(rows());
    assert.equal(s.sheet.size,2);
    assert.deepEqual(s.active(),[['18.11.2026',20],['17.11.2026',40]]);
    assert.equal(s.sheet.get(11).H,'Принял склад');
    assert.equal(s.sheet.get(11).C,'Ручная запись');
    assert.equal(s.sheet.get(11).E,'=D11+90');
  });

  test(`${file}: changing a date and clearing all quantities retires only quantity cells`,async()=>{
    const s=setup(file,method,quantity);
    await s.append(rows());
    const changed=rows();changed[1].label_date='2026-11-16';
    await s.append(changed);
    assert.deepEqual(s.active(),[['18.11.2026',20],['16.11.2026',40]]);
    assert.equal(s.sheet.get(11)[quantity],0);
    await s.append([]);
    assert.deepEqual(s.active(),[]);
    assert.equal(s.sheet.get(11).D,'17.11.2026');
  });

  test(`${file}: existing legacy rows are adopted without duplication or removal`,async()=>{
    const s=setup(file,method,quantity);
    s.legacy.push({item_id:990002,is_excess:0,row_num:10},{item_id:990002,is_excess:1,row_num:11});
    s.sheet.set(10,{A:'990002',D:'18.11.2026',[quantity]:60,H:'Отметка'});
    s.sheet.set(11,{A:'990002',D:'18.11.2026',[quantity]:5,H:'Излишек'});
    await s.append(rows());
    assert.equal(s.sheet.size,3);
    assert.deepEqual(s.active(),[['18.11.2026',20],['17.11.2026',40]]);
    assert.equal(s.sheet.get(10).H,'Отметка');
    assert.equal(s.sheet.get(11)[quantity],0);
    assert.equal(s.sheet.get(11).H,'Излишек');
    await s.append(rows());
    assert.equal(s.sheet.size,3);
  });

  test(`${file}: partial failure retains successful row binding; retry does not append it again`,async()=>{
    const s=setup(file,method,quantity);
    s.failSecond();
    await assert.rejects(s.append(rows()),/Google unavailable/);
    assert.equal(s.sheet.size,1);
    assert.equal(s.metadata().dhLabelSheetRows.length,1);
    s.recover();
    await s.append(rows());
    assert.equal(s.sheet.size,2);
    assert.deepEqual(s.active(),[['18.11.2026',20],['17.11.2026',40]]);
  });

  test(`${file}: bindings from another spreadsheet are never reused or cleared`,async()=>{
    const s=setup(file,method,quantity);
    s.metadata().dhLabelSheetRows=[
      {sheetKey:'other-spreadsheet',itemId:'990002',labelKey:'2026-11-18',rowNum:3},
    ];
    await s.append(rows());
    assert.equal(s.sheet.has(3),false);
    assert.deepEqual(s.active(),[['18.11.2026',20],['17.11.2026',40]]);
    assert.equal(s.metadata().dhLabelSheetRows.filter(r=>r.sheetKey==='other-spreadsheet').length,1);
  });
}
