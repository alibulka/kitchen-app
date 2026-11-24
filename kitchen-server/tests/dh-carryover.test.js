const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const helpers = html.slice(html.indexOf('function calcFactTotals('), html.indexOf('// Подвкладка "Факты смены"'));
const plain = value => JSON.parse(JSON.stringify(value));
const previous = [{key:'dairy',items:[{id:12,name:'ДХ Масло'}, {id:13,name:'Обычное масло'}]}];
const carry = (overrides = {}) => ({
  stationKey:'dairy',itemId:'12',itemName:'ДХ Масло',lineIdx:2,
  status:'partial',skipReason:'no_material',planQty:100,yesterdayFact:30,
  sourceDate:'2026-11-11',originDate:'2026-11-11',...overrides,
});
function context(extra = {}) {
  return vm.createContext({
    e:(type,props,...children)=>({type,props:props||{},children:children.flat(Infinity)}),
    ...extra,
  });
}
function helpersContext(extra) {
  const ctx = context(extra);
  vm.runInContext(helpers, ctx);
  return ctx;
}
const nodes = node => !node || typeof node !== 'object' ? [] : [node,...node.children.flatMap(nodes)];
const text = node => typeof node === 'string' || typeof node === 'number'
  ? String(node) : (node?.children || []).map(text).join(' ');

test('carry-only DH uses remaining plan, original station and packing index without mutating input', () => {
  const ctx = helpersContext();
  const skips = [carry(),carry(),carry({lineIdx:3,status:'done',planQty:500})];
  const before = JSON.stringify(skips);
  const rows = ctx.getDHItems([], {}, skips);
  assert.equal(rows.length,1);
  assert.equal(rows[0].plan,70);
  assert.equal(rows[0].carryPlan,70);
  assert.equal(rows[0].stationKey,'prev-dairy');
  assert.equal(rows[0].lineIdx,2);
  assert.equal(JSON.stringify(skips),before);
});

test('current plan and carry debt have distinct keys and separate quantities', () => {
  const ctx = helpersContext();
  const rows = ctx.getDHItems(previous, {12:[{qty:20}]}, [
    carry(),carry({lineIdx:3,planQty:10,yesterdayFact:null,skipReason:'no_time'}),
  ]);
  assert.equal(rows.length,2);
  assert.equal(rows[0].plan,20);
  assert.equal(rows[1].plan,80);
  assert.equal(rows[1].carryPlan,80);
  assert.deepEqual(plain(rows[1].carryReasons),['Нет сырья','Не успели']);
  assert.notEqual(ctx.dhRowKey(rows[0]),ctx.dhRowKey(rows[1]));
  assert.equal(ctx.calcFactTotals({'dairy-12-pl-0':20,'prev-dairy-12-pl-2':70})[12],90);
});

test('ordinary, unknown and fully completed yesterday lines do not become DH', () => {
  const ctx = helpersContext();
  const rows = ctx.getDHItems([], {}, [
    carry({itemId:13,itemName:'Обычное масло'}),
    carry({itemId:99,itemName:null}),
    carry({status:'done'}),
  ], previous);
  assert.equal(rows.length,0);
});

test('previous catalog supplies missing names and item-level carry plan', () => {
  const ctx = helpersContext();
  const rows = ctx.getDHItems([], {}, [carry({itemName:null,lineIdx:null,planQty:null,yesterdayFact:null})],
    previous, {12:[{qty:20},{qty:30}]});
  assert.equal(rows[0].item.name,'ДХ Масло');
  assert.equal(rows[0].plan,50);
});

test('saving total preserves carry keys and multi-line facts, including repeated saves and reductions', () => {
  const ctx = helpersContext();
  const facts = {'dairy-12-pl-0':20,'dairy-12-pl-1':5,'prev-dairy-12-pl-2':70,'meat-99-pl-0':400};
  const row = {item:{id:12},stationKey:'dairy'};
  ctx.setDHFactTotal(facts,row,25);
  assert.equal(facts['dairy-12-pl-0'],20);
  ctx.setDHFactTotal(facts,row,35);
  ctx.setDHFactTotal(facts,row,35);
  assert.equal(facts['dairy-12-pl-0'],30);
  assert.equal(facts['prev-dairy-12-pl-2'],70);
  ctx.setDHFactTotal(facts,row,10);
  assert.equal(ctx.calcFactTotals(facts)[12],80);
  assert.equal(facts['prev-dairy-12-pl-2'],70);
  assert.equal(facts['meat-99-pl-0'],400);
  const only = {};
  ctx.setDHFactTotal(only,{item:{id:12},stationKey:'prev-dairy',lineIdx:2,hasCarryover:true},15);
  assert.deepEqual(only,{'prev-dairy-12-pl-2':15});
});

test('both tabs load previous techcards and use the same carryover builder', async () => {
  let fetched = [];
  const ctx = helpersContext({
    fetch:async url => {
      fetched.push(url);
      return {ok:true,json:async()=>({techcard:{stations:previous,items:{12:[{qty:80}]}}})};
    },
    getCatalogForDate:(_date,ee,ud)=>[...(ee?.stations||[]),...(ud?.stations||[])],
  });
  const rows = await ctx.getDHItemsForShift([],{
    prevTechcardId:7,prevSkips:[carry({itemName:null,lineIdx:0,planQty:null,yesterdayFact:20})],
  });
  assert.deepEqual(fetched,['/api/techcards/7']);
  assert.equal(rows[0].plan,60);
  assert.equal((html.match(/const dhItems = await getDHItemsForShift\(catalog, sh\)/g)||[]).length,2);
});

function render(tab, carryOnly = false, inputs = {}, carryOverrides = {}) {
  const ctx = helpersContext();
  const dhItems = ctx.getDHItems(carryOnly ? [] : previous,{12:[{qty:20}]},[carry(carryOverrides)]);
  const shift = {facts:{'dairy-12-pl-0':20,'prev-dairy-12-pl-2':50},manualDhItems:[]};
  const shiftData = {shift,dhItems,factTotals:ctx.calcFactTotals(shift.facts)};
  const state = tab === 'facts'
    ? ['2026-11-12',shiftData,false,inputs,false,'',[],null,'','','',[],false,[]]
    : ['2026-11-12',shiftData,false,{},inputs,{},false,''];
  let hook = 0;
  const requests = [];
  Object.assign(ctx,{
    useState:()=>{const i=hook++;return [state[i],value=>{state[i]=typeof value==='function'?value(state[i]):value}];},
    useEffect(){},useMemo:fn=>fn(),React:{useRef:()=>({current:false})},setTimeout(){},
    fetch:async(url,options)=>{
      requests.push(JSON.parse(options.body));
      return {ok:true,json:async()=>({sheetSync:{written:1},dhFactsSync:{written:1}})};
    },
  });
  const start = html.indexOf(tab === 'facts' ? 'function DXFactsTab(' : 'function DXDistributionTab(');
  const end = html.indexOf(tab === 'facts' ? 'function DXDistributionTab(' : '// Главная вкладка ДХ/Склад',start);
  vm.runInContext(html.slice(start,end),ctx);
  const tree = tab === 'facts' ? ctx.DXFactsTab({}) : ctx.DXDistributionTab({});
  const rerender = () => {
    hook = 0;
    return tab === 'facts' ? ctx.DXFactsTab({}) : ctx.DXDistributionTab({});
  };
  return {tree,requests,shift,state,rerender};
}
for (const tab of ['facts','distribution']) {
  test(`${tab}: repeat carry hint shows latest source date and remaining debt, plus original shift`,()=>{
    const {tree}=render(tab,false,{},{
      planQty:20,yesterdayFact:10,sourceDate:'2026-11-17',originDate:'2026-11-16',
    });
    const row=nodes(tree).find(n=>n.type==='tr' && n.props.key==='carry-12');
    assert.match(text(row),/Перенос со смены 17\.11\.2026: 10 уп/);
    assert.match(text(row),/Было 20 уп, выполнено 10 уп/);
    assert.match(text(row),/Исходная смена 16\.11\.2026/);
    assert.doesNotMatch(text(row),/из прошлой смены/);
  });
  test(`${tab}: editing plan and carry separately survives repeated saves`,async()=>{
    const {tree,requests,rerender,state} = render(tab,false,{'12':'7','carry-12':'9'});
    const save = tree => nodes(tree).find(n=>n.type==='button' && text(n)===(tab==='facts'?'Сохранить факт':'Сохранить'));
    await save(tree).props.onClick();
    assert.equal(state[1].shift.facts['dairy-12-pl-0'],7);
    assert.equal(state[1].shift.facts['prev-dairy-12-pl-2'],9);
    await save(rerender()).props.onClick();
    for(const request of requests) {
      if(tab==='facts') {
        assert.equal(request.dhFacts[0].fact,16);
        assert.equal(request.dhFacts[0].plan,state[1].dhItems.reduce((sum,row)=>sum+row.plan,0));
        assert.ok(request.dhFacts[0].name);
      }
      else {
        assert.equal(request.items[0].total_fact,16);
        assert.deepEqual(request.sourceRows.map(r=>r.total_fact),[7,9]);
      }
    }
  });
  test(`${tab}: carry absent from today’s techcard remains visible and exports its fact`,async()=>{
    const {tree,requests} = render(tab,true);
    assert.match(text(tree),/ДХ Масло/);
    assert.match(text(tree),/Перенос со смены 11\.11\.2026: 70 уп/);
    const save = nodes(tree).find(n=>n.type==='button' && text(n)===(tab==='facts'?'Сохранить факт':'Сохранить'));
    await save.props.onClick();
    assert.equal(tab==='facts' ? requests[0].dhFacts[0].fact : requests[0].items[0].total_fact,50);
  });
  test(`${tab}: separate yellow carry row preserves source facts and exports one item total`,async()=>{
    const {tree,requests,shift} = render(tab);
    assert.match(text(tree),/Перенос со смены 11\.11\.2026: 70 уп/);
    assert.match(text(tree),/Нет сырья/);
    const row = nodes(tree).find(n=>n.type==='tr' && String(n.props.key)==='12');
    assert.ok(row);
    assert.match(text(row),/20/);
    assert.doesNotMatch(text(row),/Перенос/);
    const carryRow = nodes(tree).find(n=>n.type==='tr' && n.props.key==='carry-12');
    assert.ok(carryRow);
    const visibleRows = nodes(tree).filter(n=>n.type==='tr' && ['12','carry-12'].includes(String(n.props.key)));
    assert.deepEqual(visibleRows.map(n=>String(n.props.key)),['carry-12','12']);
    assert.equal(carryRow.props.style.background,'#fef3c7');
    assert.match(text(carryRow),/70/);
    const save = nodes(tree).find(n=>n.type==='button' && text(n)===(tab==='facts'?'Сохранить факт':'Сохранить'));
    await save.props.onClick();
    if(tab==='facts') {
      assert.deepEqual(requests[0].shift.facts,shift.facts);
      assert.equal(requests[0].dhFacts[0].fact,70);
    } else {
      assert.equal(requests[0].items[0].total_fact,70);
      assert.equal(requests[0].items[0].station_key,null,'do not write combined fact into a single workshop key');
      assert.equal(requests[0].items[0].to_kitchen_excess,0,'carry is not excess production');
      assert.deepEqual(requests[0].sourceRows.map(r=>[r.row_key,r.total_fact]),[['12',20],['carry-12',50]]);
    }
  });
}

test('same item with both a new yesterday shortage and an older debt is not deduplicated away',()=>{
  const ctx=helpersContext();
  const rows=ctx.getDHItems([],{},[
    carry({sourceStationKey:'dairy',planQty:30,yesterdayFact:10}),
    carry({sourceStationKey:'prev-dairy',planQty:20,yesterdayFact:10}),
  ]);
  assert.equal(rows.length,1);
  assert.equal(rows[0].plan,30);
  assert.equal(rows[0].carryDetails.length,2);
});
