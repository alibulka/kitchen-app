const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const start = html.indexOf('function technologistManagerTaskCounts(');
const end = html.indexOf('function TechnologistManagerTasks(', start);
assert.ok(start >= 0 && end > start);
const context = vm.createContext({});
vm.runInContext(html.slice(start, end), context);
const counts = tasks => Array.from(context.technologistManagerTaskCounts(tasks));

test('manager-task counter excludes cancellations and retains completed / total format', () => {
  const tasks = [
    { status: 'new' }, { status: 'new' }, { status: 'completed' },
    { status: 'cancelled' }, { status: 'cancelled' },
  ];
  const before = JSON.stringify(tasks);
  assert.deepEqual(counts(tasks), [1, 3]);
  assert.equal(JSON.stringify(tasks), before);
  tasks[0].status = 'completed';
  assert.deepEqual(counts(tasks), [2, 3]);
  tasks[1].status = 'cancelled';
  assert.deepEqual(counts(tasks), [2, 2]);
});

test('empty list and fully cancelled list both display 0/0', () => {
  assert.deepEqual(counts([]), [0, 0]);
  assert.deepEqual(counts([{ status: 'cancelled' }]), [0, 0]);
});

test('initial preload and updates use the same counting rule without hiding cancelled history', () => {
  assert.match(html, /setManagerTaskCount\(technologistManagerTaskCounts\(list\)\)/);
  assert.match(html, /onCountChange\(\.\.\.technologistManagerTaskCounts\(list\)\)/);
  assert.match(html, /const closed=tasks\.filter\(t=>t\.status==='completed'\|\|t\.status==='cancelled'\)/);
  assert.ok(!html.includes('setActsCount('), 'removed act counter must not leave an undefined callback');
});
