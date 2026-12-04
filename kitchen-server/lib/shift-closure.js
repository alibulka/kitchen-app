const shopAliases = new Map([
  ['Рыбный цех', 'Рыбный/Мясной цех'],
  ['Мясной цех', 'Рыбный/Мясной цех'],
  ['Молочный цех', 'Молочный/Соусный цех'],
  ['Соусный цех', 'Молочный/Соусный цех'],
]);

function shiftToday() {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone:'Europe/Moscow',
    year:'numeric', month:'2-digit', day:'2-digit'}).formatToParts(new Date());
  const date = Object.fromEntries(parts.map(({type, value})=>[type, value]));
  return `${date.year}-${date.month}-${date.day}`;
}

async function shiftClosureStatus(db, today = shiftToday()) {
  // Entries before the latest planned shift are historical data, including
  // shifts created before the workshop close button was introduced.
  const {rows:[latest]} = await db.query(
    `SELECT date, techcard_id, ud_techcard_id, extra_json FROM shifts
     WHERE date <= $1 AND (techcard_id IS NOT NULL OR ud_techcard_id IS NOT NULL)
     ORDER BY date DESC LIMIT 1`, [today]);
  if (!latest) return {today, workDate:today, pendingShops:[]};

  const {rows} = await db.query(
    `SELECT DISTINCT station.shop_name FROM techcard_stations AS station
     WHERE station.techcard_id IN ($1, $2) AND EXISTS (
       SELECT 1 FROM techcard_station_items AS item
       WHERE item.techcard_id = station.techcard_id AND item.station_key = station.station_key
     )`, [latest.techcard_id, latest.ud_techcard_id]);
  const closed = JSON.parse(latest.extra_json || '{}').closedShops || {};
  const pendingShops = [...new Set(rows.map(({shop_name})=>shopAliases.get(shop_name) || shop_name))]
    .filter(shop=>!closed[shop]).sort((a,b)=>a.localeCompare(b,'ru'));
  return {today, workDate:pendingShops.length ? latest.date : today, pendingShops};
}

function closureMessage({workDate, pendingShops}) {
  const [year, month, day] = workDate.split('-');
  return `Сначала сохраните смену за ${day}.${month}.${year}: ${pendingShops.join(', ')}.`;
}

module.exports = {shiftClosureStatus, closureMessage};
