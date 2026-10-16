const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { pool } = require('../db');
const objectStorage = require('../lib/objectStorage');

test('failed cloud upload cannot create local-only photos or database photo records', async t => {
  const originalPut = objectStorage.putObject;
  const originalQuery = pool.query;
  let uploads = 0;
  let queries = 0;
  objectStorage.putObject = async () => { uploads++; throw new Error('Cloud unavailable'); };
  pool.query = async () => { queries++; throw new Error('Photo metadata must not be inserted'); };
  const app = express();
  app.use('/api/quality', require('../routes/quality'));
  app.use('/api/ready-food', require('../routes/ready-food'));
  const dir = path.join(__dirname, '..', 'uploads');
  const before = fs.readdirSync(dir).sort();
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { objectStorage.putObject = originalPut; pool.query = originalQuery; server.close(); });
  for (const [endpoint, field] of [
    ['/api/quality/tasks/1/photos', 'photos'],
    ['/api/quality/standards/1/photos', 'photos'],
    ['/api/ready-food/tasks/1/photos', 'photo'],
    ['/api/ready-food/standards/1/photos', 'photo'],
  ]) {
    const body = new FormData();
    body.append(field, new Blob(['image'], { type: 'image/jpeg' }), 'image.jpg');
    const response = await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, { method: 'POST', body });
    assert.equal(response.status, 500, endpoint);
    assert.match((await response.json()).error, /Cloud unavailable/);
  }
  assert.equal(uploads, 4);
  assert.equal(queries, 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
});
