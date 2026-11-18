/**
 * Запись в лист "Передача с кухни на СКЛАД"
 * A=ID, B=Название, D=Дата наклейки, E=Дата+180, G=Количество кухня
 */
const { getAccessToken, findFirstEmptyRowInColA, writeCellsToSheet, sheetRowKey } = require('./sheets-utils');
const { pool } = require('../db');
const { kitchenDistributionRows, retiredExcessRows, writeSourceLabelRows } = require('./kitchen-distribution-rows');
const { prepareKitchenReportRows } = require('./kitchen-report-identities');

const SHEET_NAME = 'Передача с кухни на СКЛАД';
const SHEET_ROW_KEY = sheetRowKey(SHEET_NAME);

function buildCells(r, rowNum) {
  return [
    { col: 'A', value: String(r.reportId ?? r.id) },
    { col: 'B', value: r.reportName ?? r.name },
    { col: 'D', value: r.date },
    { col: 'E', value: r.date ? `=D${rowNum}+180` : '' },
    { col: 'G', value: r.qty },
  ];
}

async function appendToKitchenTransfer(items, date, {sourceMode = false} = {}) {
  for (const it of items) {
    if ((it.to_kitchen || 0) > 0 || (it.to_kitchen_excess || 0) > 0) {
      // Не подменяем отсутствующее название ID и проверяем всю пачку до записи.
      if (typeof it.name !== 'string' || !it.name.trim() || /^\d+$/.test(it.name.trim())) {
        throw new Error(`Не найдено название позиции ДХ ${it.item_id}; передача не записана`);
      }
    }
  }
  if (sourceMode || items.some(item=>item.row_key)) return writeSourceLabelRows({
    items, date, pool, sheetName:SHEET_NAME, sheetKey:SHEET_ROW_KEY,
    quantityColumn:'G', buildCells, getAccessToken, prepareKitchenReportRows,
    findFirstEmptyRowInColA, writeCellsToSheet,
  });
  const rawRows = kitchenDistributionRows(items);
  if (rawRows.length === 0) return { ok: true, appended: 0, updated: 0 };

  const token = await getAccessToken();
  const reportRows = await prepareKitchenReportRows(rawRows, token);
  let appended = 0, updated = 0;

  for (const r of reportRows) {
    const retired = await retiredExcessRows(pool, date, r, SHEET_ROW_KEY, 'G');
    const { rows: existing } = await pool.query(
      'SELECT row_num FROM shift_dh_sheet_rows WHERE shift_date=$1 AND item_id=$2 AND is_excess=$3 AND sheet_name=$4',
      [date, r.id, r.isExcess, SHEET_ROW_KEY]
    );

    if (existing.length > 0) {
      const rowNum = existing[0].row_num;
      await writeCellsToSheet(token, SHEET_NAME, [
        { rowNum, cells: buildCells(r, rowNum) },
        ...retired.filter(old => old.rowNum !== rowNum),
      ], { preserveFormulas: true });
      updated++;
    } else {
      const rowNum = await findFirstEmptyRowInColA(token, SHEET_NAME);
      await writeCellsToSheet(token, SHEET_NAME, [
        { rowNum, cells: buildCells(r, rowNum) }, ...retired,
      ], { preserveFormulas: true });
      await pool.query(
        `INSERT INTO shift_dh_sheet_rows(shift_date, item_id, is_excess, sheet_name, row_num)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT(shift_date,item_id,is_excess,sheet_name) DO UPDATE SET row_num=$5`,
        [date, r.id, r.isExcess, SHEET_ROW_KEY, rowNum]
      );
      appended++;
    }
  }

  return { ok: true, appended, updated };
}

module.exports = { appendToKitchenTransfer };
