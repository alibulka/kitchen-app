// Development/test harness: run the real browser importer, not a second parser.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const XLSX = require('xlsx');

async function parseTechcardPreview(filename) {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const buffer = fs.readFileSync(filename);
  const stationStart = html.indexOf('function stationToKey(');
  const stationEnd = html.indexOf('\nfunction ', stationStart + 1);
  const parserStart = html.indexOf('  const parseExcel=');
  const parserEnd = html.indexOf('\n  const handleSave=', parserStart);
  if ([stationStart, stationEnd, parserStart, parserEnd].some(n => n < 0)) {
    throw new Error('Не найден обработчик импорта техкарты');
  }
  return new Promise((resolve, reject) => {
    const context = {
      XLSX, window: {ensureExcelLibrary: async () => {}},
      console: {log() {}, group() {}, groupEnd() {}},
      FileReader: class {
        readAsArrayBuffer() {
          Promise.resolve(this.onload({target:{result:buffer}})).catch(reject);
        }
      },
      filename: path.basename(filename),
      onParsed: result => resolve(JSON.parse(JSON.stringify(result))),
      onMessage: message => {
        if (!message.startsWith('✓')) reject(new Error(message));
      },
    };
    vm.createContext(context);
    vm.runInContext(html.slice(stationStart, stationEnd) + '\n' +
      html.slice(parserStart, parserEnd) +
      '\nparseExcel({name:filename}, value => {if(value) onParsed(value);}, value => {if(value) onMessage(value);});', context);
  });
}

module.exports = {parseTechcardPreview};
