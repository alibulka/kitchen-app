/**
 * Запись в лист "Остатки кухни "
 * A=ID, B=Название, D=Дата наклейки, E=Дата+180, F=Количество, G=На кухне
 */
const { getAccessToken, findFirstEmptyRowInColA, writeCellsToSheet, sheetRowKey } = require('./sheets-utils');
const { pool } = require('../db');
const { kitchenDistributionRows, retiredExcessRows, writeSourceLabelRows } = require('./kitchen-distribution-rows');
const { prepareKitchenReportRows } = require('./kitchen-report-identities');

const SHEET_NAME = 'Остатки кухни ';
const SHEET_ROW_KEY = sheetRowKey(SHEET_NAME);

function buildCells(r, rowNum) {
  return [
    { col: 'A', value: String(r.reportId ?? r.id) },
    { col: 'B', value: r.reportName ?? r.name },
    { col: 'D', value: r.date },
    { col: 'E', value: r.date ? `=D${rowNum}+180` : '' },
    { col: 'F', value: r.qty },
    { col: 'G', value: 'На кухне' },
  ];
}

async function appendToKitchenResidues(items, date, {sourceMode = false} = {}) {
  if (sourceMode || items.some(item=>item.row_key)) return writeSourceLabelRows({
    items, date, pool, sheetName:SHEET_NAME, sheetKey:SHEET_ROW_KEY,
    quantityColumn:'F', buildCells, getAccessToken, prepareKitchenReportRows,
    findFirstEmptyRowInColA, writeCellsToSheet,
  });
  const rawRows = kitchenDistributionRows(items);
  if (rawRows.length === 0) return { ok: true, appended: 0, updated: 0 };

  const token = await getAccessToken();
  const reportRows = await prepareKitchenReportRows(rawRows, token);
  let appended = 0, updated = 0;

  for (const r of reportRows) {
    const retired = await retiredExcessRows(pool, date, r, SHEET_ROW_KEY, 'F');
    // Ищем сохранённый номер строки
    const { rows: existing } = await pool.query(
      'SELECT row_num FROM shift_dh_sheet_rows WHERE shift_date=$1 AND item_id=$2 AND is_excess=$3 AND sheet_name=$4',
      [date, r.id, r.isExcess, SHEET_ROW_KEY]
    );

    if (existing.length > 0) {
      // Обновляем существующую строку
      const rowNum = existing[0].row_num;
      await writeCellsToSheet(token, SHEET_NAME, [
        { rowNum, cells: buildCells(r, rowNum) },
        ...retired.filter(old => old.rowNum !== rowNum),
      ], { preserveFormulas: true });
      updated++;
    } else {
      // Находим первую пустую строку и пишем туда
      const rowNum = await findFirstEmptyRowInColA(token, SHEET_NAME);
      await writeCellsToSheet(token, SHEET_NAME, [
        { rowNum, cells: buildCells(r, rowNum) }, ...retired,
      ], { preserveFormulas: true });
      // Сохраняем номер строки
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

module.exports = { appendToKitchenResidues };
