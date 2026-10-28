const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
function component(name, end) {
  const start = html.indexOf(`function ${name}(`);
  const finish = html.indexOf(end, start);
  assert.ok(start > 0 && finish > start);
  return html.slice(start, finish);
}
const components = {
  ManagerPage: component('ManagerPage', 'function KitchenManagerPage('),
  KitchenManagerPage: component('KitchenManagerPage', 'const BASE_FIELDS'),
};
const nodes = node => !node || typeof node !== 'object' ? [] :
  [node, ...node.children.flatMap(nodes)];
const text = node => typeof node === 'string' ? node : (node?.children || []).map(text).join(' ');

for (const [name, source] of Object.entries(components)) {
  function render(tab) {
    let hook = 0;
    const context = {
      useState: initial => [hook++ === 0 ? tab : initial, () => {}],
      useMemo: fn => fn(), URLSearchParams, location: { search: '' },
      e: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    };
    // Child component symbols are opaque: rendering must not load issuance.
    for (const symbol of source.matchAll(/\be\(([A-Z]\w*)/g)) context[symbol[1]] = symbol[1];
    vm.createContext(context);
    vm.runInContext(source, context);
    return context[name]({ shopGroups: [], workshopGroups: [] });
  }

  test(`${name}: navigation hides issuance and keeps kitchen, techcards and DH`, () => {
    const tree = render(name === 'ManagerPage' ? 'dashboard' : 'kitchen');
    const labels = nodes(tree).filter(node => node.type === 'button').map(text);
    assert.ok(!labels.some(label => /Выдача/.test(label)));
    for (const label of ['Кухня', 'Техкарты', 'ДХ / Склад']) {
      assert.ok(labels.some(text => text.includes(label)), `${label} missing`);
    }
    if (name === 'ManagerPage') {
      assert.ok(labels.some(text => text.includes('Сотрудники')));
      assert.ok(labels.some(text => text.includes('Технолог')));
    }
  });

  test(`${name}: even stale issuance tab state cannot render IssuanceTab`, () => {
    assert.ok(!nodes(render('issuance')).some(node => node.type === 'IssuanceTab'));
  });
}
