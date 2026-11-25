const fs = require('node:fs');
const path = require('node:path');
const {parseTechcardPreview} = require('../lib/parse-techcard-preview');

async function main() {
  if (!process.argv[2]) throw new Error('Укажите путь к Excel техкарте');
  const parsed = await parseTechcardPreview(process.argv[2]);
  const target = path.join(__dirname, '../../generated-artifacts/process-preview.json');
  fs.mkdirSync(path.dirname(target), {recursive:true});
  fs.writeFileSync(target, JSON.stringify(parsed));
  console.log(`Тестовый просмотр: ${parsed.stations.length} станций; без записи в базу или Google`);
}
main().catch(error => {console.error(error.message); process.exitCode = 1;});
