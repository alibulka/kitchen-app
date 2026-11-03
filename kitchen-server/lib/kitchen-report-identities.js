// Reporting aliases apply only to the two kitchen output tabs. Keep row.id
// unchanged: persistent row bindings and all storage/control checks use source IDs.
const { fetchWithTimeout } = require('./sheets-utils');

const LIBRARY_SPREADSHEET_ID = '1CbQzuYzJ7vfzNfm3tb1UgyvIZO8Rh7bI9dXlMgv0FSQ';
const LIBRARY_SHEET = 'Библиотека ДХ ЗАМ';
const isFrozenName = name => /(?:^|\s)ЗАМ(?:\s|$)/iu.test(String(name || ''));

function parseFrozenLibrary(values) {
  const aliases = new Map();
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const frozenId = String(row[2] ?? '').trim();
    if (!frozenId) continue;
    const reportId = String(row[0] ?? '').trim();
    const reportName = String(row[1] ?? '').trim();
    if (!/^\d+$/.test(frozenId) || !/^\d+$/.test(reportId) ||
        frozenId === reportId || !reportName || /^\d+$/.test(reportName) ||
        isFrozenName(reportName)) {
      throw new Error(`Некорректное соответствие в «${LIBRARY_SHEET}», строка ${i + 1}`);
    }
    const previous = aliases.get(frozenId);
    if (previous && (previous.reportId !== reportId || previous.reportName !== reportName)) {
      throw new Error(`Неоднозначное соответствие ДХ ЗАМ ${frozenId} в «${LIBRARY_SHEET}»`);
    }
    aliases.set(frozenId, { reportId, reportName });
  }
  return aliases;
}

async function prepareKitchenReportRows(rows, token) {
  if (!rows.length) return [];
  const range = encodeURIComponent(`'${LIBRARY_SHEET}'!A:D`);
  const response = await fetchWithTimeout(
    `https://sheets.googleapis.com/v4/spreadsheets/${LIBRARY_SPREADSHEET_ID}/values/${range}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const data = await response.json();
  if (!response.ok || data.error) {
    throw new Error(`Не удалось прочитать «${LIBRARY_SHEET}»: ${data.error?.message || response.status}`);
  }
  if (!Array.isArray(data.values) || data.values.length < 2) {
    throw new Error(`Пустая библиотека «${LIBRARY_SHEET}»; выгрузка не записана`);
  }
  const aliases = parseFrozenLibrary(data.values);
  // Validate the entire batch before either writer starts changing sheet cells.
  return rows.map(row => {
    const alias = aliases.get(String(row.id).trim());
    if (!alias && isFrozenName(row.name)) {
      throw new Error(`Не найден охлаждённый аналог ДХ ЗАМ ${row.id} в «${LIBRARY_SHEET}»; выгрузка не записана`);
    }
    return alias ? { ...row, ...alias } : { ...row };
  });
}

module.exports = { prepareKitchenReportRows, parseFrozenLibrary };
