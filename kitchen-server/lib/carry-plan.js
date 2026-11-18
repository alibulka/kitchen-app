// Resolve the plan of a prev-* task from the debt that arrived on that day,
// not from that day's unrelated techcard plan. Cached only within one request.
function createCarryPlanResolver(pool) {
  const days = new Map();
  const plans = new Map();
  const before = date => {
    const d = new Date(date + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  };
  const baseStation = key => key.replace(/^(?:prev-)+/, '');
  async function day(date) {
    if (!days.has(date)) days.set(date, (async () => {
      const {rows:[shift]} = await pool.query(
        'SELECT techcard_id, ud_techcard_id FROM shifts WHERE date=$1', [date]);
      if (!shift) return {statuses:[], facts:[], lines:[]};
      const ids = [shift.techcard_id, shift.ud_techcard_id].filter(Boolean);
      const [statuses, facts, lines, overrides] = await Promise.all([
        pool.query('SELECT station_key, item_id, done, skip_reason FROM shift_item_status WHERE shift_date=$1', [date]),
        pool.query('SELECT station_key, item_id, line_idx, value FROM shift_facts_n WHERE shift_date=$1', [date]),
        ids.length ? pool.query(
          `SELECT item_id,line_idx,qty,volume,pack_name FROM techcard_pack_lines WHERE techcard_id IN (${ids.map((_,i)=>'$'+(i+1)).join(',')})`,
          ids) : Promise.resolve({rows:[]}),
        pool.query('SELECT item_id, lines_json FROM shift_pack_lines WHERE shift_date=$1', [date]),
      ]);
      const effectiveLines = [...lines.rows];
      for (const row of overrides.rows) {
        for (let i = effectiveLines.length - 1; i >= 0; i--) {
          if (String(effectiveLines[i].item_id) === String(row.item_id)) effectiveLines.splice(i, 1);
        }
        JSON.parse(row.lines_json).forEach((line, index) => effectiveLines.push({
          item_id:row.item_id, line_idx:index, qty:line.qty,
          volume:line.volume, pack_name:line.packName,
        }));
      }
      return {statuses:statuses.rows, facts:facts.rows, lines:effectiveLines};
    })());
    return days.get(date);
  }
  async function resolve(date, station, itemId, lineIdx) {
    const key = [date,station,itemId,lineIdx].join('|');
    if (!plans.has(key)) plans.set(key, (async () => {
      if (!station.startsWith('prev-')) {
        const data = await day(date);
        const line = data.lines.find(r => String(r.item_id) === String(itemId) && Number(r.line_idx) === lineIdx);
        return {qty:Number(line?.qty) || 0, volume:line?.volume || '',
          packName:line?.pack_name || '', originDate:date};
      }
      const previousDate = before(date);
      const data = await day(previousDate);
      let qty = 0, metadata = {};
      for (const status of data.statuses) {
        if (!status.skip_reason || !status.station_key.endsWith(`-${itemId}-pl`) ||
            Number(status.item_id) !== lineIdx) continue;
        const sourceStation = status.station_key.slice(0, -(`-${itemId}-pl`.length));
        if (baseStation(sourceStation) !== baseStation(station)) continue;
        const plan = await resolve(previousDate, sourceStation, itemId, lineIdx);
        const fact = data.facts.find(r => r.station_key === sourceStation &&
          String(r.item_id) === String(itemId) && Number(r.line_idx) === lineIdx);
        const remaining = Math.max(0, plan.qty - (Number(fact?.value) || 0));
        if (!remaining) continue;
        qty += remaining;
        if (!metadata.originDate || plan.originDate < metadata.originDate) metadata = plan;
      }
      return {...metadata, qty};
    })());
    return plans.get(key);
  }
  return resolve;
}

module.exports = {createCarryPlanResolver};
