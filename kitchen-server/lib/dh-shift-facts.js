function conflict(message = 'Факты смены изменились на другом устройстве. Обновите данные перед сохранением.') {
  return Object.assign(new Error(message), {status:409});
}

async function readShiftForUpdate(client, date) {
  const {rows:[shift]} = await client.query(
    'SELECT extra_json,techcard_id,ud_techcard_id FROM shifts WHERE date=$1'+
    (typeof client.release === 'function' ? ' FOR UPDATE' : ''), [date]);
  if (!shift) throw Object.assign(new Error('Смена не найдена'), {status:404});
  return shift;
}

async function updateShiftMetadata(pool, date, update) {
  const apply = async client => {
    const shift = await readShiftForUpdate(client, date);
    const extra = JSON.parse(shift.extra_json || '{}');
    await update(extra);
    await client.query('UPDATE shifts SET extra_json=$1 WHERE date=$2', [JSON.stringify(extra), date]);
  };
  return pool.withTransaction ? pool.withTransaction(apply) : apply(pool);
}

const factKey = /^(.+)-(\d+)-pl-(\d+)$/;
const numberOrNull = value => value == null ? null : Number(value);

// DH saves must never replay a full shift snapshot: no techcard, completion,
// employees or unrelated facts are written by this path.
async function saveDHShiftFacts(pool, date, body) {
  const {shift, dhFacts, dhManualOnly, expectedFacts, expectedManualDhItems} = body;
  if (!Array.isArray(expectedManualDhItems) ||
      (!dhManualOnly && (!expectedFacts || typeof expectedFacts !== 'object'))) {
    throw conflict('Обновите страницу: для безопасного сохранения ДХ нужна новая версия формы.');
  }
  const manual = shift.manualDhItems || [];
  if (!Array.isArray(manual) || manual.some(row => !row || !String(row.name || '').trim() ||
      !Number.isFinite(Number(row.fact || 0)) || Number(row.fact || 0) < 0 ||
      !Number.isFinite(Number(row.plan || 0)) || Number(row.plan || 0) < 0)) {
    throw Object.assign(new Error('Некорректные ручные позиции ДХ'), {status:400});
  }
  await pool.withTransaction(async client => {
    const stored = await readShiftForUpdate(client, date);
    const extra = JSON.parse(stored.extra_json || '{}');
    if (JSON.stringify(extra.manualDhItems || []) !== JSON.stringify(expectedManualDhItems)) throw conflict();
    if (!dhManualOnly) {
      if (('techcardId' in shift && (shift.techcardId || null) !== (stored.techcard_id || null)) ||
          ('udTechcardId' in shift && (shift.udTechcardId || null) !== (stored.ud_techcard_id || null))) {
        throw conflict('Техкарта смены изменилась. Обновите данные перед сохранением ДХ.');
      }
      const ids = new Set(dhFacts.map(row=>String(row.item_id)));
      const {rows} = await client.query(
        'SELECT station_key,item_id,line_idx,value FROM shift_facts_n WHERE shift_date=$1', [date]);
      const actual = Object.fromEntries(rows.map(row=>[
        `${row.station_key}-${row.item_id}-pl-${row.line_idx}`, row.value,
      ]));
      const allowed = key => {
        const match = key.match(factKey);
        return match && ids.has(match[2]);
      };
      const checkKeys = new Set([...Object.keys(actual), ...Object.keys(expectedFacts)]);
      for (const key of checkKeys) {
        if (allowed(key) && numberOrNull(actual[key]) !== numberOrNull(expectedFacts[key])) throw conflict();
      }
      const changes = [];
      for (const [key,value] of Object.entries(shift.facts || {})) {
        if (!allowed(key) || numberOrNull(value) === numberOrNull(actual[key])) continue;
        if (!Number.isFinite(Number(value)) || Number(value) < 0) {
          throw Object.assign(new Error('Некорректный факт ДХ'), {status:400});
        }
        changes.push([key, value]);
      }
      for (const [key,value] of changes) {
        const [,station,item,line] = key.match(factKey);
        await client.query(
          `INSERT INTO shift_facts_n(shift_date,station_key,item_id,line_idx,value) VALUES($1,$2,$3,$4,$5)
           ON CONFLICT(shift_date,station_key,item_id,line_idx) DO UPDATE SET value=$5`,
          [date,station,item,Number(line),Number(value)]);
      }
    }
    if (JSON.stringify(manual) !== JSON.stringify(extra.manualDhItems || [])) {
      extra.manualDhItems = manual;
      await client.query('UPDATE shifts SET extra_json=$1 WHERE date=$2', [JSON.stringify(extra), date]);
    }
  });
}

module.exports = {saveDHShiftFacts, readShiftForUpdate, updateShiftMetadata, conflict};
