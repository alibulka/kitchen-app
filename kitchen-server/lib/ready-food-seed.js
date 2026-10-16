const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = 'ready_food_standards_by_item_v3';

// Split the checked-in snapshot without splitting semicolons or newlines inside
// quoted descriptions. Only data INSERTs are allowed to run at application start;
// schema changes belong to the development schema / Publish flow.
function seedStatements(source) {
  const statements = [];
  let current = '';
  let quoted = false;
  let comment = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (comment) {
      if (c === '\n') { comment = false; current += '\n'; }
      continue;
    }
    if (!quoted && c === '-' && source[i + 1] === '-') {
      comment = true; i++; continue;
    }
    if (c === "'") {
      current += c;
      if (quoted && source[i + 1] === "'") { current += source[++i]; continue; }
      quoted = !quoted;
      continue;
    }
    if (c === ';' && !quoted) {
      if (current.trim()) statements.push(current.trim());
      current = '';
    } else current += c;
  }
  if (quoted || current.trim()) throw new Error('Незавершённый SQL справочника готовой еды');
  return statements.filter(sql => {
    if (/^(BEGIN|COMMIT)$/i.test(sql)) return false;
    if (/^ALTER TABLE ready_food_wrappers ADD COLUMN IF NOT EXISTS process_description TEXT$/i.test(sql)) return false;
    if (!/^INSERT INTO (ready_food_products|ready_food_wrappers|quality_standards)\(/.test(sql)) {
      throw new Error('Недопустимая команда в справочнике готовой еды');
    }
    return true;
  });
}

async function seedReadyFood(pool, { postgres = Boolean(process.env.DATABASE_URL), source } = {}) {
  return pool.withTransaction(async client => {
    if (postgres) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [MIGRATION]);
    const { rows } = await client.query('SELECT 1 FROM data_migrations WHERE name=$1', [MIGRATION]);
    if (rows.length) return { skipped: true };
    const statements = seedStatements(source ?? fs.readFileSync(path.join(__dirname, '..', 'replit-seed.sql'), 'utf8'));
    // Internal IDs from another database are not portable. Serialize identity
    // checks and writes, retaining every existing standard and its references.
    if (postgres) await client.query('LOCK TABLE quality_standards IN SHARE ROW EXCLUSIVE MODE');
    // Align BEFORE allocating new IDs, without moving a sequence backwards.
    if (postgres) {
      await client.query(`
        SELECT setval(pg_get_serial_sequence('quality_standards', 'id'),
          GREATEST((SELECT COALESCE(MAX(id), 1) FROM quality_standards),
                   (SELECT last_value FROM quality_standards_id_seq)), true)
      `);
    }
    const counts = { products: 0, wrappers: 0, standards: 0 };
    for (const sql of statements) {
      let result;
      const key = sql.startsWith('INSERT INTO ready_food_products(') ? 'products'
        : sql.startsWith('INSERT INTO ready_food_wrappers(') ? 'wrappers' : 'standards';
      if (key === 'standards') {
        const standard = sql.match(/^INSERT INTO quality_standards\(id,([^)]+)\) VALUES\(\d+,([\s\S]*)\) ON CONFLICT DO NOTHING$/);
        const identity = standard?.[2].match(/^(\d+),'(?:[^']|'')*','(блюдо|ГЕ)',/);
        if (!standard || !identity) throw new Error('Некорректная запись эталона в справочнике');
        result = await client.query(
          `INSERT INTO quality_standards(${standard[1]})
           SELECT ${standard[2]}
           WHERE NOT EXISTS (
             SELECT 1 FROM quality_standards WHERE item_id=$1 AND company=$2
           )`,
          [Number(identity[1]), identity[2]]
        );
      } else {
        result = await client.query(sql);
      }
      counts[key] += result.rowCount || 0;
    }
    await client.query('INSERT INTO data_migrations(name) VALUES($1)', [MIGRATION]);
    console.log('[ready-food-seed] Справочник загружен:', JSON.stringify(counts));
    return { skipped: false, ...counts };
  });
}

module.exports = { seedReadyFood, seedStatements };
