// Descriptions belong to a specific imported techcard, never the shared items
// catalogue. A later import must not rewrite instructions in previous shifts.
function collectProcessDescriptions(stations) {
  const result = {};
  function visit(item) {
    if (typeof item.processDescription === 'string' && item.processDescription.trim()) {
      result[String(item.id)] = item.processDescription.trim();
    }
    (item.subPreps || []).forEach(visit);
  }
  (stations || []).forEach(st => (st.items || []).forEach(visit));
  return result;
}

module.exports = {collectProcessDescriptions};
