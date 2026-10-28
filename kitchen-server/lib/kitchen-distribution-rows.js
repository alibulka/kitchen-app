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

module.exports = { kitchenDistributionRows, retiredExcessRows };
