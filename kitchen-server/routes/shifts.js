const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { shiftClosureStatus, closureMessage } = require('../lib/shift-closure');
const { sheetRowKey } = require('../lib/sheets-utils');
const { validateSourceRows, saveSourceRows } = require('../lib/dh-distribution-sources');
const { createCarryPlanResolver } = require('../lib/carry-plan');
const { saveDHShiftFacts } = require('../lib/dh-shift-facts');
let writeFacts, writeFacts2;
try { ({ writeFacts, writeFacts2 } = require('../lib/facts-sheets')); } catch {}
let writeFactsToControlSheet;
try { ({ writeFactsToControlSheet } = require('../lib/dh-control-sheet')); } catch {}
let appendToKitchenResidues;
try { ({ appendToKitchenResidues } = require('../lib/kitchen-residues-sheet')); } catch {}

// ─── Чтение смены ─────────────────────────────────────────────────────────────

async function buildShift(date, {dhStorage = false} = {}) {
  const { rows: [shiftRow] } = await pool.query(
    'SELECT date, techcard_id, ud_techcard_id, extra_json FROM shifts WHERE date = $1', [date]
  );
  if (!shiftRow) return null;

  const [{ rows: statusRows }, { rows: empRows }, { rows: factRows }, { rows: stationStartRows }] = await Promise.all([
    pool.query('SELECT station_key, item_id, done, done_at, skip_reason, skip_at FROM shift_item_status WHERE shift_date = $1', [date]),
    pool.query('SELECT station_key, item_id, employee_id FROM shift_item_employees WHERE shift_date = $1', [date]),
    pool.query('SELECT station_key, item_id, line_idx, value FROM shift_facts_n WHERE shift_date = $1', [date]),
    pool.query('SELECT station_key, start_time FROM shift_station_start WHERE shift_date = $1', [date]),
  ]);

  const doneFlags = {};
  const doneTimes = {};
  const skipReasons = {};
  const skipTimes = {};
  for (const r of statusRows) {
    const key = `${r.station_key}-${r.item_id}`;
    doneFlags[key] = r.done === 1;
    if (r.done_at) doneTimes[key] = r.done_at;
    if (r.skip_reason) {
      skipReasons[key] = r.skip_reason;
      if (r.skip_at) skipTimes[key] = r.skip_at;
    }
  }

  // Переносы из предыдущего дня: расширенная логика
  const prevDate = getPrevDate(date);
  let prevSkips = [];
  let prevTechcardId = null, prevUdTechcardId = null;
  if (prevDate) {
    const { rows: [prevShiftRow] } = await pool.query(
      'SELECT techcard_id, ud_techcard_id FROM shifts WHERE date=$1', [prevDate]
    );
    if (prevShiftRow) {
      prevTechcardId = prevShiftRow.techcard_id || null;
      prevUdTechcardId = prevShiftRow.ud_techcard_id || null;
    }

    const prevTcIds = prevShiftRow ? [prevShiftRow.techcard_id, prevShiftRow.ud_techcard_id].filter(Boolean) : [];
    const planQtyMap = {}; // itemId|lineIdx → qty (for skip-check)
    const planLineMap = {}; // itemId|lineIdx → {qty, volume, packName}
    if (prevTcIds.length > 0) {
      const ph = prevTcIds.map((_,i) => `$${i+1}`).join(',');
      const { rows: planRows } = await pool.query(
        `SELECT item_id, line_idx, qty, volume, pack_name FROM techcard_pack_lines WHERE techcard_id IN (${ph}) ORDER BY item_id, line_idx`,
        prevTcIds
      );
      for (const r of planRows) {
        const k = `${r.item_id}|${r.line_idx}`;
        planQtyMap[k] = r.qty;
        planLineMap[k] = { qty: r.qty, volume: r.volume || '', packName: r.pack_name || '' };
      }
    }

    const [{ rows: prevAllStatusRows }, { rows: prevFactRows }, {rows:prevOverrides}] = await Promise.all([
      pool.query(
        'SELECT station_key, item_id, done, skip_reason, skip_at FROM shift_item_status WHERE shift_date=$1',
        [prevDate]
      ),
      pool.query(
        'SELECT station_key, item_id, line_idx, value FROM shift_facts_n WHERE shift_date=$1',
        [prevDate]
      ),
      dhStorage ? pool.query('SELECT item_id, lines_json FROM shift_pack_lines WHERE shift_date=$1', [prevDate])
        : Promise.resolve({rows:[]}),
    ]);
    for (const row of prevOverrides) {
      JSON.parse(row.lines_json).forEach((line, index) => {
        const key = `${row.item_id}|${index}`;
        planQtyMap[key] = Number(line.qty) || 0;
        planLineMap[key] = {qty:planQtyMap[key], volume:line.volume || '', packName:line.packName || ''};
      });
    }

    // Факты вчера: stationKey|itemId|lineIdx → value
    const prevFactMap = {};
    for (const r of prevFactRows) {
      prevFactMap[`${r.station_key}|${r.item_id}|${r.line_idx}`] = r.value;
    }

    // Разбираем статусы на pack-line и item-level
    const packLineRows = [];
    const itemLevelRows = [];
    for (const r of prevAllStatusRows) {
      if (r.station_key.endsWith('-pl')) {
        const parts = r.station_key.split('-');
        parts.pop(); // 'pl'
        const itemId = parts.pop();
        const stationKey = parts.join('-');
        packLineRows.push({ stationKey, itemId, lineIdx: Number(r.item_id), done: r.done === 1, skipReason: r.skip_reason, skipAt: r.skip_at });
      } else {
        itemLevelRows.push({ stationKey: r.station_key, itemId: r.item_id, done: r.done === 1, skipReason: r.skip_reason, skipAt: r.skip_at });
      }
    }

    // Повторный перенос работает с остатком, пришедшим на вчерашнюю смену.
    const resolveCarryPlan = dhStorage ? createCarryPlanResolver(pool) : null;
    for (const row of packLineRows) {
      if (!dhStorage || !row.stationKey.startsWith('prev-')) continue;
      row.carryPlan = await resolveCarryPlan(prevDate, row.stationKey, row.itemId, row.lineIdx);
    }

    // Находим "проблемные позиции" — те, у которых хоть одна упаковка со skip_reason
    // и при этом факт < план (или факт не указан). Если done=1 и fact >= plan — не переносим.
    const carriedKeys = new Set();
    for (const r of packLineRows) {
      if (!r.skipReason) continue;
      if (r.done) {
        const fact = prevFactMap[`${r.stationKey}|${r.itemId}|${r.lineIdx}`] ?? null;
        const plan = r.carryPlan?.qty ?? planQtyMap[`${r.itemId}|${r.lineIdx}`] ?? null;
        if (fact !== null && plan !== null && Number(fact) >= Number(plan)) continue; // выполнено полностью
      }
      carriedKeys.add(`${r.stationKey}|${r.itemId}`);
    }
    // Item-level: только явно пропущенные (done=0, skip_reason)
    for (const r of itemLevelRows) {
      if (r.skipReason && !r.done) carriedKeys.add(`${r.stationKey}|${r.itemId}`);
    }

    // Имена позиций для carryover
    const prevItemIds = [...new Set(packLineRows.map(r => r.itemId))];
    const itemNameMap = {};
    if (prevItemIds.length > 0) {
      const iph = prevItemIds.map((_,i) => `$${i+1}`).join(',');
      const { rows: nameRows } = await pool.query(
        `SELECT item_id, name FROM items WHERE item_id IN (${iph})`, prevItemIds
      );
      for (const r of nameRows) itemNameMap[r.item_id] = r.name;
    }

    // Для каждой проблемной позиции включаем ВСЕ её pack-line строки со статусами
    for (const r of packLineRows) {
      const key = `${r.stationKey}|${r.itemId}`;
      if (!carriedKeys.has(key)) continue;
      let status;
      if (r.skipReason) {
        status = r.done ? 'partial' : 'skipped';
      } else {
        status = r.done ? 'done' : 'pending';
      }
      const yesterdayFact = prevFactMap[`${r.stationKey}|${r.itemId}|${r.lineIdx}`] ?? null;
      const ld = r.carryPlan || planLineMap[`${r.itemId}|${r.lineIdx}`] || {};
      prevSkips.push({
        stationKey: dhStorage ? r.stationKey.replace(/^(?:prev-)+/, '') : r.stationKey,
        sourceStationKey:r.stationKey, sourceDate:prevDate,
        originDate:r.carryPlan?.originDate || prevDate,
        itemId: r.itemId, lineIdx: r.lineIdx,
        status, skipReason: r.skipReason, skipAt: r.skipAt, yesterdayFact,
        itemName: itemNameMap[r.itemId] || null,
        volume: ld.volume || null, packName: ld.packName || ld.pack_name || null, planQty: ld.qty ?? null,
      });
    }

    // Item-level переносы (позиции без pack lines)
    for (const r of itemLevelRows) {
      if (r.skipReason && !r.done) {
        prevSkips.push({ stationKey: r.stationKey, sourceDate:prevDate, originDate:prevDate,
          itemId: r.itemId, lineIdx: null, status: 'skipped', skipReason: r.skipReason, skipAt: r.skipAt, yesterdayFact: null });
      }
    }
  }

  // Если для смены нет времён начала станций — берём глобальные настройки
  let stationStartTimes = {};
  if (stationStartRows.length > 0) {
    for (const r of stationStartRows) stationStartTimes[r.station_key] = r.start_time;
  } else {
    const { rows: globalRows } = await pool.query('SELECT station_key, start_time FROM station_config');
    for (const r of globalRows) stationStartTimes[r.station_key] = r.start_time;
  }

  const doneBy = {};
  for (const r of empRows) {
    const key = `${r.station_key}-${r.item_id}`;
    if (!doneBy[key]) doneBy[key] = [];
    doneBy[key].push(r.employee_id);
  }

  const facts = {};
  for (const r of factRows) {
    facts[`${r.station_key}-${r.item_id}-pl-${r.line_idx}`] = r.value;
  }

  const itemPackLines = await buildItemPackLines(shiftRow.techcard_id, shiftRow.ud_techcard_id, date);

  const extra = shiftRow.extra_json ? JSON.parse(shiftRow.extra_json) : {};

  return {
    date,
    techcardId: shiftRow.techcard_id || null,
    udTechcardId: shiftRow.ud_techcard_id || null,
    doneFlags, doneTimes, skipReasons, skipTimes, prevSkips,
    prevTechcardId, prevUdTechcardId,
    doneBy, facts, itemPackLines, stationStartTimes, assignments: {},
    manualDhItems: extra.manualDhItems || [],
    closedShops: extra.closedShops || {},
  };
}

async function buildItemPackLines(techcardId, udTechcardId, date) {
  const itemPackLines = {};

  async function loadLines(tcId) {
    if (!tcId) return;
    const { rows } = await pool.query(`
      SELECT item_id, volume, pack_name, destination, from_warehouse, qty, source
      FROM techcard_pack_lines WHERE techcard_id = $1 ORDER BY item_id, line_idx
    `, [tcId]);
    for (const r of rows) {
      if (!itemPackLines[r.item_id]) itemPackLines[r.item_id] = [];
      itemPackLines[r.item_id].push({
        volume: r.volume, packName: r.pack_name,
        destination: r.destination, fromWarehouse: r.from_warehouse, qty: r.qty,
        source: r.source || 'EE',
      });
    }
  }

  // EE первые, потом УД — чтобы в таблице шли в правильном порядке
  await loadLines(techcardId);
  await loadLines(udTechcardId);

  // Переопределения упаковки из самой смены (приоритет над техкартой)
  const { rows: plRows } = await pool.query(
    'SELECT item_id, lines_json FROM shift_pack_lines WHERE shift_date = $1', [date]
  );
  for (const r of plRows) itemPackLines[r.item_id] = JSON.parse(r.lines_json);

  return itemPackLines;
}

// ─── Запись смены ─────────────────────────────────────────────────────────────

const RE_FACT_KEY = /^(.+)-(\d+)-pl-(\d+)$/;

async function saveShift(date, shift) {
  const techcardId = shift.techcardId || null;
  const udTechcardId = shift.udTechcardId || null;

  await pool.withTransaction(async (client) => {
    const {rows:[existing]} = await client.query('SELECT extra_json, techcard_id, ud_techcard_id FROM shifts WHERE date=$1'+
      (typeof client.release === 'function' ? ' FOR UPDATE' : ''), [date]);
    const oldEE = existing?.techcard_id || null;
    const oldUD = existing?.ud_techcard_id || null;
    if (techcardId !== oldEE || udTechcardId !== oldUD) {
      const status = await shiftClosureStatus(client);
      const replacingPlan = (oldEE && techcardId !== oldEE) || (oldUD && udTechcardId !== oldUD);
      if (status.pendingShops.length && (date > status.workDate ||
          (date === status.workDate && replacingPlan))) {
        throw Object.assign(new Error(closureMessage(status)), {status:409});
      }
      if (date === status.workDate && !status.pendingShops.length && (oldEE || oldUD)) {
        throw Object.assign(new Error('Смена уже закрыта. Примените техкарту в следующую смену.'), {status:409});
      }
    }
    const extraJson = JSON.stringify({
      ...JSON.parse(existing?.extra_json || '{}'),
      manualDhItems: shift.manualDhItems || [],
    });
    await client.query(`
      INSERT INTO shifts(date, techcard_id, ud_techcard_id, extra_json) VALUES($1, $2, $3, $4)
      ON CONFLICT(date) DO UPDATE SET techcard_id = $2, ud_techcard_id = $3, extra_json = $4, updated_at = NOW()::text
    `, [date, techcardId, udTechcardId, extraJson]);

    // Статусы выполнения + skip — UPSERT чтобы не затирать отметки других устройств
    const allKeys = new Set([
      ...Object.keys(shift.doneFlags || {}),
      ...Object.keys(shift.skipReasons || {}),
    ]);
    for (const compKey of allKeys) {
      const { stationKey, itemId } = splitCompKey(compKey);
      const done = !!(shift.doneFlags || {})[compKey];
      const doneAt = (shift.doneTimes || {})[compKey] || null;
      // Отметка сотрудника означает завершение работы, но факт может быть ниже
      // плана: в этом случае явно выбранная причина должна сохраниться.
      // Снятие причины передаётся отдельно через skipReasons.
      const skipReason = (shift.skipReasons || {})[compKey] || null;
      const skipAt = skipReason ? ((shift.skipTimes || {})[compKey] || null) : null;
      await client.query(
        `INSERT INTO shift_item_status(shift_date, station_key, item_id, done, done_at, skip_reason, skip_at)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT(shift_date, station_key, item_id) DO UPDATE SET done=$4, done_at=$5, skip_reason=$6, skip_at=$7`,
        [date, stationKey, itemId, done ? 1 : 0, doneAt, skipReason, skipAt]
      );
    }

    // Времена начала станций для этой смены
    await client.query('DELETE FROM shift_station_start WHERE shift_date = $1', [date]);
    for (const [stationKey, startTime] of Object.entries(shift.stationStartTimes || {})) {
      await client.query(
        'INSERT INTO shift_station_start(shift_date, station_key, start_time) VALUES($1,$2,$3)',
        [date, stationKey, startTime]
      );
    }

    // Сотрудники — обновляем только по конкретным позициям (не удаляем всю смену)
    for (const [compKey, empIds] of Object.entries(shift.doneBy || {})) {
      const { stationKey, itemId } = splitCompKey(compKey);
      // Гарантируем наличие строки статуса
      await client.query(
        `INSERT INTO shift_item_status(shift_date, station_key, item_id, done)
         VALUES($1,$2,$3,$4) ON CONFLICT(shift_date, station_key, item_id) DO NOTHING`,
        [date, stationKey, itemId, (shift.doneFlags || {})[`${stationKey}-${itemId}`] ? 1 : 0]
      );
      // Заменяем сотрудников только для этой позиции
      await client.query(
        'DELETE FROM shift_item_employees WHERE shift_date=$1 AND station_key=$2 AND item_id=$3',
        [date, stationKey, itemId]
      );
      if (Array.isArray(empIds) && empIds.length > 0) {
        for (const empId of empIds) {
          await client.query(
            `INSERT INTO shift_item_employees(shift_date, station_key, item_id, employee_id)
             VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
            [date, stationKey, itemId, empId]
          );
        }
      }
    }

    // Фактические количества — UPSERT по позиции
    for (const [key, value] of Object.entries(shift.facts || {})) {
      const m = key.match(RE_FACT_KEY);
      if (!m) continue;
      const [, stationKey, itemId, lineIdx] = m;
      await client.query(
        `INSERT INTO shift_facts_n(shift_date, station_key, item_id, line_idx, value)
         VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(shift_date, station_key, item_id, line_idx) DO UPDATE SET value=$5`,
        [date, stationKey, itemId, Number(lineIdx), value == null ? null : Number(value)]
      );
    }

    // shift_pack_lines — manual overrides; no UI for this yet, skip saving
  });
}

function getPrevDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function splitCompKey(compKey) {
  const sep = compKey.lastIndexOf('-');
  return { stationKey: compKey.slice(0, sep), itemId: compKey.slice(sep + 1) };
}


// Определяем плановую дату для каждого факта и пишем в Google Sheets
async function syncFactsToSheet(date, factsMap) {
  // Получаем техкарты текущей и предыдущей смены
  const { rows: [cur] } = await pool.query(
    'SELECT techcard_id, ud_techcard_id FROM shifts WHERE date=$1', [date]);
  if (!cur) return;

  // Для каждого факта: найти технкарту содержащую эту строку и дату смены с ней
  // Берём все техкарты всех смен (до текущей даты включительно) с датами
  const { rows: allShiftTcs } = await pool.query(
    `SELECT s.date, tpl.item_id, tpl.line_idx, tpl.volume, tpl.pack_name, tpl.qty
     FROM shifts s
     JOIN techcard_pack_lines tpl ON tpl.techcard_id = s.techcard_id
     WHERE s.date <= $1
     ORDER BY s.date DESC`, [date]);

  // Индекс: "item_id-line_idx" → [{date, volume, pack_name}, ...] — от новых к старым
  const tcByItem = {};
  for (const r of allShiftTcs) {
    const k = `${r.item_id}-${r.line_idx}`;
    if (!tcByItem[k]) tcByItem[k] = [];
    tcByItem[k].push(r);
  }

  // Для каждого факта определяем плановую дату и собираем обновления
  const updates = [];
  for (const [key, value] of Object.entries(factsMap)) {
    if (value == null) continue;
    const m = key.match(/^(.+)-(\d+)-pl-(\d+)$/);
    if (!m) continue;
    const itemId = m[2];
    const lineIdx = Number(m[3]);
    const lookupKey = `${itemId}-${lineIdx}`;

    const candidates = tcByItem[lookupKey];
    if (!candidates || !candidates.length) continue;

    // Позиция считается выполненной только если done=1 И факт >= план
    const { rows: doneRows } = await pool.query(
      `SELECT sis.shift_date
       FROM shift_item_status sis
       WHERE sis.item_id=$1 AND sis.done=1
       AND sis.shift_date IN (${candidates.map((_,i)=>`$${i+2}`).join(',')})`,
      [itemId, ...candidates.map(c=>c.date)]);

    const doneDates = new Set();
    for (const dr of doneRows) {
      const candidate = candidates.find(c => c.date === dr.shift_date);
      if (!candidate) continue;
      const planQty = Number(candidate.qty || 0);
      if (planQty === 0) { doneDates.add(dr.shift_date); continue; }
      const { rows: factRows } = await pool.query(
        `SELECT COALESCE(SUM(value), 0) AS total FROM shift_facts_n
         WHERE item_id=$1 AND line_idx=$2 AND shift_date=$3`,
        [itemId, lineIdx, dr.shift_date]);
      if (Number(factRows[0]?.total || 0) >= planQty) doneDates.add(dr.shift_date);
    }

    // planDate = самая ранняя невыполненная дата после последней полностью выполненной
    // Это корректно обрабатывает случай когда позиция одновременно в нескольких техкартах
    const lastFullyDone = candidates.find(c => doneDates.has(c.date)); // DESC → самая новая выполненная
    const notDone = lastFullyDone
      ? candidates.filter(c => c.date > lastFullyDone.date && !doneDates.has(c.date))
      : candidates.filter(c => !doneDates.has(c.date));
    const planEntry = notDone.length
      ? notDone.reduce((a, b) => a.date < b.date ? a : b) // самая ранняя невыполненная
      : candidates[0];

    const packLine = planEntry;
    const planDate = planEntry.date;

    // Суммируем факты по всем сменам от planDate до date (перенос может быть несколько дней)
    const stationKey = m[1];
    const { rows: sumRows } = await pool.query(
      `SELECT COALESCE(SUM(value), 0) AS total FROM shift_facts_n
       WHERE item_id=$1 AND line_idx=$2 AND shift_date >= $3 AND shift_date <= $4`,
      [itemId, lineIdx, planDate, date]);
    const totalFact = Number(sumRows[0]?.total || 0);

    updates.push({
      itemId,
      volume: packLine.volume,
      packName: packLine.pack_name,
      planDate,
      factValue: totalFact,
    });
  }

  if (updates.length) {
    await writeFacts(updates);
    // Второй файл получает факт только из явного сохранения вкладки «Факт ДХ».
  }
}

// ─── Маршруты ─────────────────────────────────────────────────────────────────

router.get('/index', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT date FROM shifts ORDER BY date DESC');
    res.json({ dates: rows.map(r => r.date) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/summary', async (req, res) => {
  try {
    const { rows: shifts } = await pool.query(`
      SELECT s.date, s.techcard_id, s.ud_techcard_id, t.name AS techcard_name
      FROM shifts s LEFT JOIN techcards t ON t.id = s.techcard_id
      ORDER BY s.date DESC
    `);
    const summary = await Promise.all(shifts.map(async row => {
      const tcIds = [row.techcard_id, row.ud_techcard_id].filter(Boolean);
      const placeholders = tcIds.map((_,i) => `$${i+1}`).join(',');
      const [totalRes, doneRes] = await Promise.all([
        tcIds.length > 0
          ? pool.query(
              `SELECT COUNT(DISTINCT item_id) AS cnt FROM techcard_pack_lines WHERE techcard_id IN (${placeholders})`,
              tcIds
            )
          : Promise.resolve({ rows: [{ cnt: 0 }] }),
        pool.query(
          "SELECT COUNT(DISTINCT item_id) AS cnt FROM shift_item_status WHERE shift_date = $1 AND done = 1 AND station_key NOT LIKE '%-pl'",
          [row.date]
        ),
      ]);
      return {
        date:         row.date,
        techcardId:   row.techcard_id,
        techcardName: row.techcard_name,
        totalItems:   Number(totalRes.rows[0]?.cnt || 0),
        doneItems:    Number(doneRes.rows[0]?.cnt  || 0),
      };
    }));
    res.json({ summary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/closure-status', async (_req, res) => {
  try {
    res.json(await shiftClosureStatus(pool));
  } catch (error) {
    res.status(500).json({error:'Не удалось проверить закрытие смены'});
  }
});

router.get('/:date', async (req, res) => {
  try {
    const shift = await buildShift(req.params.date, {dhStorage:req.query?.view === 'dh-storage'});
    res.json({ shift });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:date/close-shop', async (req, res) => {
  const { date } = req.params;
  const { shop, taskKeys } = req.body || {};
  if (typeof shop !== 'string' || !shop.trim() || !Array.isArray(taskKeys) ||
      !taskKeys.length || taskKeys.some(key => typeof key !== 'string' || !key)) {
    return res.status(400).json({error: 'Не удалось определить задания цеха'});
  }

  try {
    const closedAt = new Date().toISOString();
    const postgres = Boolean(process.env.DATABASE_URL);
    const closedShopsUpdate = postgres
      ? `jsonb_set(COALESCE(NULLIF(extra_json, '')::jsonb, '{}'::jsonb), '{closedShops}',
           COALESCE(NULLIF(extra_json, '')::jsonb->'closedShops', '{}'::jsonb) || $1::jsonb)::text`
      : `json_set(COALESCE(extra_json, '{}'), '$.closedShops',
           json_patch(COALESCE(json_extract(extra_json, '$.closedShops'), '{}'), $1))`;
    const taskRows = postgres ? 'jsonb_array_elements_text($3::jsonb)' : 'json_each($3)';
    const {rowCount} = await pool.withTransaction(client=>client.query(
      `UPDATE shifts
       SET extra_json = ${closedShopsUpdate}
       WHERE date = $2 AND NOT EXISTS (
         SELECT 1 FROM ${taskRows} AS task
         WHERE NOT EXISTS (
           SELECT 1 FROM shift_item_status AS status
           WHERE status.shift_date = $2 AND status.station_key || '-' || status.item_id = task.value
             AND (status.done = 1 OR trim(COALESCE(status.skip_reason, '')) <> '')
         )
       )`,
      [JSON.stringify({[shop]: closedAt}), date, JSON.stringify(taskKeys)]
    ));
    if (!rowCount) return res.status(409).json({error: 'Не все отметки сохранены. Проверьте заготовки и повторите сохранение.'});
    const message = JSON.stringify({type:'shop_shift_closed', date, shop, closedAt});
    req.app.get('wss')?.clients.forEach(client => {
      if (client.readyState === 1) client.send(message);
    });
    res.json({closedAt});
  } catch (err) {
    res.status(500).json({error: 'Не удалось сохранить смену цеха'});
  }
});

router.post('/:date', async (req, res) => {
  const { date } = req.params;
  let { shift } = req.body;
  const { clientId, syncControl, dhFacts, dhManualOnly } = req.body;
  if (!shift) return res.status(400).json({ error: 'shift required' });
  if (dhFacts !== undefined) {
    if (!syncControl || !Array.isArray(dhFacts) || dhFacts.some(it =>
      !it || !String(it.item_id ?? '').trim() || typeof it.fact !== 'number' ||
      !Number.isFinite(it.fact) || it.fact < 0 ||
      (it.plan !== undefined && (typeof it.plan !== 'number' || !Number.isFinite(it.plan) || it.plan < 0)) ||
      (it.name !== undefined && (typeof it.name !== 'string' || !it.name.trim()))
    ) || new Set(dhFacts.map(it => String(it.item_id).trim())).size !== dhFacts.length) {
      return res.status(400).json({ error: 'Некорректный список фактов ДХ' });
    }
  }

  try {
    if (dhFacts !== undefined || dhManualOnly) {
      await saveDHShiftFacts(pool, date, req.body);
      shift = await buildShift(date);
    } else await saveShift(date, shift);
    const wss = req.app.get('wss');
    if (wss) {
      const msg = JSON.stringify({ type: 'shift_updated', date, shift, clientId: clientId || null });
      wss.clients.forEach(c => { if (c.readyState === 1) c.send(msg); });
    }
    // Обычные отметки цехов не запускают выгрузку. Только явное сохранение Факта ДХ.
    let controlSync = null;
    let dhFactsSync = null;
    const factsKeys = shift.facts ? Object.keys(shift.facts) : [];
    // Запись в "Контроль 2026" при сохранении Факта ДХ
    console.log('[control-debug] syncControl=', syncControl, 'fn=', !!writeFactsToControlSheet, 'creds=', !!process.env.GOOGLE_CREDENTIALS_JSON, 'factsKeys=', factsKeys.length);
    if (syncControl && writeFactsToControlSheet && process.env.GOOGLE_CREDENTIALS_JSON) {
      const factTotals = {};
      factsKeys.forEach(k => {
        const m = k.match(RE_FACT_KEY);
        if (m) {
          const id = String(m[2]);
          factTotals[id] = (factTotals[id] || 0) + (Number(shift.facts[k]) || 0);
        }
      });
      const items = Object.entries(factTotals).map(([item_id, fact]) => ({ item_id, fact, isManual: false }));
      // Добавляем ручные позиции с планом и фактом
      (shift.manualDhItems || []).forEach(it => {
        const id = String(it.id || it.uid);
        const fact = Number(it.fact) || 0;
        const plan = Number(it.plan) || 0;
        if (fact > 0 || plan > 0) {
          // Заменяем если уже есть в items (не должно быть, но на всякий случай)
          const existing = items.find(i => i.item_id === id);
          if (existing) { existing.fact = fact; existing.plan = plan; existing.isManual = true; }
          else items.push({ item_id: id, fact, plan, isManual: true });
        }
      });
      console.log('[control-debug] items=', items.length, 'date=', date);
      try {
        controlSync = await writeFactsToControlSheet(date, items);
        console.log('[control-debug] result=', JSON.stringify(controlSync));
      } catch (e) {
        console.error('[dh-control-sheet] Ошибка:', e.message);
        controlSync = { status: 'error', message: e.message };
      }
    }
    if (syncControl && dhFacts !== undefined) {
      try {
        if (typeof writeFacts2 !== 'function') throw new Error('Выгрузка факта ДХ недоступна');
        // Дата берётся из выбранной смены, без переноса на старые плановые даты.
        // Передаём только позиции, показанные во вкладке «Факт ДХ», не все факты цехов.
        dhFactsSync = await writeFacts2(dhFacts.map(it => ({
          itemId: String(it.item_id).trim(), planDate: date, factValue: it.fact,
          ...(it.name !== undefined ? {name: it.name} : {}),
          ...(it.plan !== undefined ? {planValue: it.plan} : {}),
        })));
      } catch (e) {
        console.error('[dh-facts-sheet] Ошибка:', e.message);
        dhFactsSync = { status: 'error', message: e.message };
      }
    }
    res.json({ ok: true, controlSync, dhFactsSync,
      ...((dhFacts !== undefined || dhManualOnly) ? {shift} : {}) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});


// ДХ / Склад — распределение по кухне и складу
router.get('/:date/dh-storage', async (req, res) => {
  const { date } = req.params;
  try {
    const { rows } = await pool.query(
      'SELECT item_id, to_kitchen, to_storage, label_date, to_kitchen_excess, label_date_excess FROM shift_dh_storage WHERE shift_date=$1', [date]);
    const { rows:[shift] } = await pool.query('SELECT extra_json FROM shifts WHERE date=$1', [date]);
    const extra = JSON.parse(shift?.extra_json || '{}');
    res.json({ items: rows, sourceRows:extra.dhDistributionRows || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:date/dh-storage', async (req, res) => {
  const { date } = req.params;
  const { items, sourceRows } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'items required' });
  if (sourceRows !== undefined) {
    try { validateSourceRows(sourceRows, items); }
    catch (error) { return res.status(400).json({error:error.message}); }
  }
  try {
    // Читаем предыдущее состояние ДО обновления — для сравнения
    const { rows: prevRows } = await pool.query(
      'SELECT item_id, to_kitchen, label_date, to_kitchen_excess, label_date_excess FROM shift_dh_storage WHERE shift_date=$1', [date]);
    const prevMap = {};
    prevRows.forEach(r => { prevMap[r.item_id] = r; });

    await pool.withTransaction(async client => {
      if (sourceRows) await saveSourceRows(client, date, sourceRows);
      for (const it of items) {
        await client.query(
          `INSERT INTO shift_dh_storage(shift_date, item_id, to_kitchen, to_storage, label_date, to_kitchen_excess, label_date_excess)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(shift_date, item_id) DO UPDATE SET to_kitchen=$3, to_storage=$4, label_date=$5, to_kitchen_excess=$6, label_date_excess=$7`,
          [date, it.item_id, it.to_kitchen ?? 0, it.to_storage ?? 0, it.label_date ?? null, it.to_kitchen_excess ?? 0, it.label_date_excess ?? null]);
      }
    });

    // Определяем только новые или изменённые позиции для записи в Sheets
    const changedItems = items.filter(it => {
      const prev = prevMap[it.item_id];
      if (!prev) return true; // новая позиция
      return (
        (it.to_kitchen ?? 0) !== Number(prev.to_kitchen) ||
        (it.label_date ?? null) !== (prev.label_date ?? null) ||
        (it.to_kitchen_excess ?? 0) !== Number(prev.to_kitchen_excess) ||
        (it.label_date_excess ?? null) !== (prev.label_date_excess ?? null)
      );
    });

    // Синхронизация с Google Sheets "Контроль 2026"
    let sheetSync = null;
    if (writeFactsToControlSheet && process.env.GOOGLE_CREDENTIALS_JSON) {
      console.log('[control] начало записи');
      try {
        const sheetItems = items.map(it => ({ item_id: it.item_id, fact: it.to_kitchen ?? 0 }));
        sheetSync = await writeFactsToControlSheet(date, sheetItems);
        console.log('[control] завершено:', JSON.stringify(sheetSync));
      } catch (e) {
        console.error('[dh-control-sheet] Ошибка записи:', e.message);
        sheetSync = { status: 'error', message: e.message };
      }
    }

    // Позиции без строки в Sheets или с изменёнными данными
    const { rows: sheetRows } = await pool.query(
      'SELECT item_id, is_excess, sheet_name FROM shift_dh_sheet_rows WHERE shift_date=$1', [date]);
    const hasResiduesRow = new Set(sheetRows.filter(r=>r.sheet_name===sheetRowKey('Остатки кухни ')).map(r=>`${r.item_id}-${r.is_excess}`));
    const hasTransferRow = new Set(sheetRows.filter(r=>r.sheet_name===sheetRowKey('Передача с кухни на СКЛАД')).map(r=>`${r.item_id}-${r.is_excess}`));

    const needsSheetWrite = items.filter(it => {
      const prev = prevMap[it.item_id];
      const changed = !prev ||
        (it.to_kitchen ?? 0) !== Number(prev.to_kitchen) ||
        (it.label_date ?? null) !== (prev.label_date ?? null) ||
        (it.to_kitchen_excess ?? 0) !== Number(prev.to_kitchen_excess) ||
        (it.label_date_excess ?? null) !== (prev.label_date_excess ?? null);
      const missingRow = !hasResiduesRow.has(`${it.item_id}-0`) || !hasTransferRow.has(`${it.item_id}-0`);
      return changed || missingRow;
    });

    // Запись в "Остатки кухни "
    let residuesSync = null;
    const residueItems = sourceRows || needsSheetWrite;
    if (appendToKitchenResidues && process.env.GOOGLE_CREDENTIALS_JSON && (sourceRows || residueItems.length > 0)) {
      console.log('[residues] начало записи, items=', needsSheetWrite.length);
      try {
        residuesSync = await appendToKitchenResidues(residueItems, date, {sourceMode:!!sourceRows});
        console.log('[residues] завершено:', JSON.stringify(residuesSync));
      } catch (e) {
        console.error('[kitchen-residues-sheet] Ошибка:', e.message);
        residuesSync = { status: 'error', message: e.message };
      }
      console.log('[residues] после записи');
    }

    // "Передача с кухни на СКЛАД" записывается отдельно в 15:00 МСК
    // на следующий день после даты работ; здесь сохраняем актуальное распределение для планировщика.

    // Синхронизация фактов: распределение ДХ → Факт ДХ
    console.log('[dh-storage] синхронизация фактов, items=', items.length);
    for (const it of items) {
      if (it.total_fact === undefined || it.total_fact === null) continue;
      if (!sourceRows && !it.is_manual && it.station_key) {
        // Обновляем shift_facts_n для обычных позиций
        await pool.query(
          `INSERT INTO shift_facts_n(shift_date, station_key, item_id, line_idx, value)
           VALUES($1,$2,$3,$4,$5)
           ON CONFLICT(shift_date, station_key, item_id, line_idx) DO UPDATE SET value=$5`,
          [date, it.station_key, String(it.item_id), 0, it.total_fact]
        );
      }
    }
    // Обновляем fact ручных позиций в extra_json
    const manualUpdates = sourceRows ? [] : items.filter(it => it.is_manual && it.total_fact !== undefined);
    if (manualUpdates.length > 0) {
      const { rows: [shiftRow] } = await pool.query('SELECT extra_json FROM shifts WHERE date=$1', [date]);
      if (shiftRow) {
        const extra = shiftRow.extra_json ? JSON.parse(shiftRow.extra_json) : {};
        const factMap = {};
        manualUpdates.forEach(it => { factMap[String(it.item_id)] = it.total_fact; });
        (extra.manualDhItems || []).forEach(m => {
          const id = String(m.id || m.uid);
          if (factMap[id] !== undefined) m.fact = factMap[id];
        });
        await pool.query('UPDATE shifts SET extra_json=$1 WHERE date=$2', [JSON.stringify(extra), date]);
      }
    }

    console.log('[dh-storage] отправляем ответ');
    res.json({ ok: true, sheetSync, residuesSync });
  } catch (err) {
    console.error('[dh-storage] CATCH ERROR:', err.message, err.stack);
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
  }
});


module.exports = router;
module.exports.syncFactsToSheet = syncFactsToSheet;
