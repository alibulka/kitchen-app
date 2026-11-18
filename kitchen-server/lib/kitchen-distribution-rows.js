const { isoToDDMMYYYY } = require('./sheets-utils');

// Keep distribution/UI rows separate; combine only exported quantities with
// an explicitly selected, identical label date. An unset date is not a match.
function kitchenDistributionRows(items) {
  return items.flatMap(it => {
    const normal = Number(it.to_kitchen || 0);
    const excess = Number(it.to_kitchen_excess || 0);
    const base = { id: it.item_id, name: it.name || '' };
    if (normal > 0 && excess > 0 && it.label_date &&
        it.label_date === it.label_date_excess) {
      return [{ ...base, date: isoToDDMMYYYY(it.label_date),
        qty: normal + excess, isExcess: 0, merged: true }];
    }
    const rows = [];
    if (normal > 0) rows.push({ ...base, date: isoToDDMMYYYY(it.label_date), qty: normal, isExcess: 0 });
    if (excess > 0) rows.push({ ...base, date: isoToDDMMYYYY(it.label_date_excess), qty: excess, isExcess: 1 });
    return rows;
  });
}

// Retain the mapping so a later split can reuse the old excess row. Never
// delete sheet rows or overwrite warehouse acceptance/other manual columns.
async function retiredExcessRows(pool, date, row, sheetKey, quantityColumn) {
  if (!row.merged) return [];
  const { rows } = await pool.query(
    'SELECT row_num FROM shift_dh_sheet_rows WHERE shift_date=$1 AND item_id=$2 AND is_excess=$3 AND sheet_name=$4',
    [date, row.id, 1, sheetKey]
  );
  return rows.map(r => ({ rowNum: r.row_num, cells: [{ col: quantityColumn, value: 0 }] }));
}

// A source snapshot can contain plan + carry, each with normal and excess
// quantities. Label date, not source or excess, identifies the exported batch.
function sourceLabelRows(items) {
  const grouped = new Map();
  for (const item of items) {
    for (const [part, amount, label] of [
      ['main', item.to_kitchen, item.label_date],
      ['excess', item.to_kitchen_excess, item.label_date_excess],
    ]) {
      const qty = Number(amount) || 0;
      if (qty <= 0) continue;
      const labelKey = label || `unset:${item.row_key}:${part}`;
      const key = JSON.stringify([String(item.item_id), labelKey]);
      const existing = grouped.get(key);
      if (existing) existing.qty += qty;
      else grouped.set(key, {
        id:item.item_id, name:item.name || '', date:isoToDDMMYYYY(label),
        qty, labelKey, isExcess:part === 'excess' ? 1 : 0,
      });
    }
  }
  return [...grouped.values()];
}

// Serialize full snapshots for a work date. Source rows and row bindings live
// in the existing shift metadata; the legacy schema and bindings stay intact.
const sourceWrites = new Map();
async function writeSourceLabelRows(options) {
  const key = options.date;
  const previous = sourceWrites.get(key) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => writeSourceSnapshot(options));
  sourceWrites.set(key, pending);
  try { return await pending; }
  finally { if (sourceWrites.get(key) === pending) sourceWrites.delete(key); }
}

async function writeSourceSnapshot({
  items, date, pool, sheetName, sheetKey, quantityColumn, buildCells,
  getAccessToken, prepareKitchenReportRows, findFirstEmptyRowInColA, writeCellsToSheet,
}) {
  const {rows:[shift]} = await pool.query('SELECT extra_json FROM shifts WHERE date=$1', [date]);
  if (!shift) throw new Error('Не найдена смена для сохранения строк ДХ');
  const extra = JSON.parse(shift.extra_json || '{}');
  const refs = (extra.dhLabelSheetRows || []).filter(ref => ref.sheetKey === sheetKey);
  const {rows:legacy} = await pool.query(
    'SELECT item_id,is_excess,row_num FROM shift_dh_sheet_rows WHERE shift_date=$1 AND sheet_name=$2',
    [date, sheetKey]);
  const rawRows = sourceLabelRows(items);
  if (!rawRows.length && !refs.length && !legacy.length) return {ok:true,appended:0,updated:0};
  const token = await getAccessToken();
  const reportRows = await prepareKitchenReportRows(rawRows, token);
  const reserved = new Set(refs.map(ref => ref.rowNum));
  const active = new Set(), updates = [];
  let appended = 0, updated = 0;

  for (const row of reportRows) {
    let ref = refs.find(r => String(r.itemId) === String(row.id) && r.labelKey === row.labelKey);
    let fresh = false;
    if (!ref) {
      // Adopt an old main/excess row only once. Keep its manual columns.
      const old = legacy.find(r => String(r.item_id) === String(row.id) &&
        Number(r.is_excess) === row.isExcess && !reserved.has(r.row_num));
      let rowNum;
      if (old) rowNum = old.row_num;
      else {
        // Write each new row before looking for the next empty one.
        rowNum = await findFirstEmptyRowInColA(token, sheetName);
        if (reserved.has(rowNum)) throw new Error('Google вернул уже занятую строку; повторите сохранение');
        fresh = true;
      }
      ref = {sheetKey, itemId:String(row.id), labelKey:row.labelKey, rowNum};
      refs.push(ref);
      reserved.add(rowNum);
    }
    active.add(ref.rowNum);
    const update = {rowNum:ref.rowNum, cells:buildCells(row, ref.rowNum)};
    if (fresh) {
      await writeCellsToSheet(token, sheetName, [update], {preserveFormulas:true});
      // Reserve the binding immediately. A later failure must not append this
      // successfully written batch again on retry.
      await persistRefs();
      appended++;
    } else {
      updates.push(update);
      updated++;
    }
  }

  const obsolete = new Set([...refs.map(r=>r.rowNum), ...legacy.map(r=>r.row_num)]);
  for (const rowNum of obsolete) {
    if (!active.has(rowNum)) updates.push({rowNum, cells:[{col:quantityColumn,value:0}]});
  }
  if (updates.length) await writeCellsToSheet(token, sheetName, updates, {preserveFormulas:true});
  await persistRefs();
  return {ok:true, appended, updated};

  async function persistRefs() {
    // Re-read after Google calls so other shift metadata is not overwritten.
    const {rows:[current]} = await pool.query('SELECT extra_json FROM shifts WHERE date=$1', [date]);
    if (!current) throw new Error('Смена удалена во время сохранения ДХ');
    const metadata = JSON.parse(current.extra_json || '{}');
    metadata.dhLabelSheetRows = [
      ...(metadata.dhLabelSheetRows || []).filter(ref=>ref.sheetKey !== sheetKey), ...refs,
    ];
    await pool.query('UPDATE shifts SET extra_json=$1 WHERE date=$2', [JSON.stringify(metadata), date]);
  }
}

module.exports = { kitchenDistributionRows, retiredExcessRows, sourceLabelRows, writeSourceLabelRows };
