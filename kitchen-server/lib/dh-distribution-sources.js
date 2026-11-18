// Keep plan/carry inputs independently; the control sheet still uses item totals.
const {readShiftForUpdate, conflict} = require('./dh-shift-facts');
function validateSourceRows(sourceRows, items) {
  if (!Array.isArray(sourceRows)) throw new Error('sourceRows must be an array');
  const seen = new Set();
  const totals = new Map();
  for (const row of sourceRows) {
    const id = String(row.item_id);
    const key = row.has_carryover ? 'carry-' + id : id;
    if (row.row_key !== key || seen.has(key)) throw new Error('Invalid or duplicate source row');
    seen.add(key);
    if (!row.is_manual && (!/^\d+$/.test(id) || !row.station_key ||
        row.station_key.startsWith('prev-') !== !!row.has_carryover)) {
      throw new Error('Invalid source station');
    }
    for (const field of ['to_kitchen', 'to_kitchen_excess', 'total_fact']) {
      if (!Number.isFinite(row[field]) || row[field] < 0) throw new Error('Invalid source quantity');
    }
    for (const field of ['label_date', 'label_date_excess']) {
      const value = row[field];
      if (value == null || value === '') continue;
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
          !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) {
        throw new Error('Invalid label date');
      }
    }
    if (row.total_fact !== row.to_kitchen + row.to_kitchen_excess) throw new Error('Invalid source total');
    if (row.expected_fact !== undefined && (!Number.isFinite(row.expected_fact) || row.expected_fact < 0)) {
      throw new Error('Invalid expected fact');
    }
    if (!Number.isInteger(row.line_idx) || row.line_idx < 0) throw new Error('Invalid packing line');
    const total = totals.get(id) || {main:0, excess:0};
    total.main += row.to_kitchen;
    total.excess += row.to_kitchen_excess;
    totals.set(id, total);
  }
  if (items.length !== totals.size) throw new Error('Source totals do not match items');
  const ids = new Set();
  for (const item of items) {
    const id = String(item.item_id), total = totals.get(id);
    if (ids.has(id) || !total || total.main !== item.to_kitchen ||
        total.excess !== item.to_kitchen_excess) throw new Error('Source totals do not match items');
    ids.add(id);
  }
}

async function saveSourceRows(client, date, sourceRows) {
  const shift = await readShiftForUpdate(client, date);
  const extra = JSON.parse(shift.extra_json || '{}');
  for (const row of sourceRows) {
    if (row.is_manual) {
      const manual = (extra.manualDhItems || []).find(item=>String(item.id || item.uid) === String(row.item_id));
      if (!manual) throw conflict('Список ручных позиций изменился. Обновите данные.');
      const fact = Number(manual.fact) || 0;
      if (fact !== (row.expected_fact ?? row.total_fact)) throw conflict();
      manual.fact = row.total_fact;
      continue;
    }
    const {rows} = await client.query(
      'SELECT station_key, line_idx, value FROM shift_facts_n WHERE shift_date=$1 AND item_id=$2',
      [date, String(row.item_id)]);
    const matching = rows.filter(r => r.station_key.startsWith('prev-') === !!row.has_carryover);
    const actual = matching.reduce((sum, r) => sum + (Number(r.value) || 0), 0);
    if (actual !== (row.expected_fact ?? row.total_fact)) throw conflict();
    let delta = row.total_fact - actual;
    const updates = [];
    if (delta > 0) {
      const target = matching.find(r => r.station_key === row.station_key && r.line_idx === row.line_idx);
      updates.push({station_key:row.station_key, line_idx:row.line_idx, value:(Number(target?.value) || 0) + delta});
    } else if (delta < 0) {
      for (const fact of matching) {
        const take = Math.min(Number(fact.value) || 0, -delta);
        updates.push({...fact, value:(Number(fact.value) || 0) - take});
        delta += take;
        if (!delta) break;
      }
    }
    for (const fact of updates) {
      await client.query(
        `INSERT INTO shift_facts_n(shift_date,station_key,item_id,line_idx,value) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(shift_date,station_key,item_id,line_idx) DO UPDATE SET value=$5`,
        [date, fact.station_key, String(row.item_id), fact.line_idx, fact.value]);
    }
  }
  extra.dhDistributionRows = sourceRows;
  await client.query('UPDATE shifts SET extra_json=$1 WHERE date=$2', [JSON.stringify(extra), date]);
}

module.exports = {validateSourceRows, saveSourceRows};
