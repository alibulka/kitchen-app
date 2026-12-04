const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const XLSX = require('xlsx');
const {parseTechcardPreview} = require('../lib/parse-techcard-preview');
const {collectProcessDescriptions} = require('../lib/techcard-process');
const routeSource = fs.readFileSync(path.join(__dirname, '../routes/techcards.js'), 'utf8');

test('real importer attaches separate parent/child processes and does not leak them to next items', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-import-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const rows = [
    ['Рабочее место - Горячий цех / Конвектомат'],
    ['ID#3250 Заготовка: Грушевый чатни'],
    ['ID#4328 Заготовка: Груша очищенная'],
    ['Описание технологического процесса:\nГрушу вымыть и очистить'],
    ['ID','Ингредиент','Брутто, г','Нетто, г'],
    [11654,'Груша',9631,4186],
    ['Вес готовой продукции: 4186 г'],
    ['Описание технологического процесса:\nНарезать кубиком.\nГотовить 1 час при 180 °C.'],
    ['ID','Ингредиент','Брутто, г','Нетто, г'],
    [4328,'Груша очищенная',4186,4186],
    ['Вес готовой продукции: 5680 г'],
    ['ID','Продукт в упаковке','Объем','Упаковка','Назначение','Со склада','Количество'],
    [3250,'Грушевый чатни','40 g','50 мл','Ручная сборка',0,142],
    ['Всего:','','','','','',142],
    ['ID#5000 Заготовка: Без описания'],
    ['ID','Ингредиент','Брутто, г','Нетто, г'],
    [1,'Вода',100,100],
    ['Вес готовой продукции: 100 г'],
  ];
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),'Лист1');
  const filename=path.join(dir,'fixture.xlsx');
  XLSX.writeFile(book,filename);
  const data=await parseTechcardPreview(filename);
  const [parent,next] = data.stations[0].items;
  assert.equal(parent.processDescription,'Нарезать кубиком.\nГотовить 1 час при 180 °C.');
  assert.equal(parent.subPreps[0].processDescription,'Грушу вымыть и очистить');
  assert.equal(next.processDescription,undefined);
  assert.equal(data.packLines[3250][0].qty,142);
  assert.deepEqual(collectProcessDescriptions(data.stations),{
    3250:'Нарезать кубиком.\nГотовить 1 час при 180 °C.',
    4328:'Грушу вымыть и очистить',
  });
});

test('descriptions persist in per-techcard JSON, without new global item columns', async () => {
  const calls=[];
  let handler;
  const client={query:async(sql,params)=>{calls.push({sql,params}); return {rows:[{id:777}]};}};
  const context={
    router:{post:(_url,fn)=>handler=fn}, collectProcessDescriptions,
    shiftClosureStatus:async()=>({pendingShops:[]}),
    pool:{withTransaction:fn=>fn(client)}, saveTechcardData:async()=>{},
    console,
  };
  vm.createContext(context);
  vm.runInContext(routeSource.slice(routeSource.indexOf("router.post('/',"),routeSource.indexOf("router.put('/:id',")),context);
  let result;
  await handler({body:{name:'Test',stations:[{key:'hot',items:[{id:3250,processDescription:'Чатни',
    subPreps:[{id:4328,processDescription:'Груша'}]}]}]}},
    {json:value=>{result=value;},status(){return this;}});
  assert.equal(result.ok,true);
  const saved=JSON.parse(calls[0].params[3]);
  assert.deepEqual(saved.processDescriptions,{'3250':'Чатни','4328':'Груша'});
});

test('old techcards without descriptions still load; each card returns its own process',async()=>{
  let descriptions={'3250':'Старый рецепт','4328':'Старая подготовка'};
  const context={pool:{query:async sql=>{
    if(sql.includes('SELECT id, name, filename')) return {rows:[{id:1,items_json:JSON.stringify({processDescriptions:descriptions,ingAmounts:{},subIngAmounts:{}})}]};
    if(sql.includes('SELECT station_key, shop_name')) return {rows:[{station_key:'hot',shop_name:'Горячий цех'}]};
    if(sql.includes('SELECT tsi.station_key')) return {rows:[{station_key:'hot',item_id:3250,item_name:'Чатни'}]};
    if(sql.includes('WITH RECURSIVE')) return {rows:[{parent_id:3250,sub_item_id:4328,sub_item_name:'Груша'}]};
    return {rows:[]};
  }}};
  vm.createContext(context);
  vm.runInContext(routeSource.slice(routeSource.indexOf('async function buildTechcard('),routeSource.indexOf('// ─── Запись техкарты'))+
    '\n'+routeSource.slice(routeSource.indexOf('function groupBy('),routeSource.indexOf('module.exports')),context);
  const old=await context.buildTechcard(1);
  descriptions={'3250':'Новый рецепт'};
  const newer=await context.buildTechcard(2);
  assert.equal(old.stations[0].items[0].processDescription,'Старый рецепт');
  assert.equal(old.stations[0].items[0].subPreps[0].processDescription,'Старая подготовка');
  assert.equal(newer.stations[0].items[0].processDescription,'Новый рецепт');
  descriptions={};
  assert.equal((await context.buildTechcard(3)).stations[0].items[0].processDescription,'');
});
