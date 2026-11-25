require('dotenv').config();
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { createCompressedIndexHandler } = require('./lib/compressed-index');
const { stripInlineExcel } = require('./lib/browser-startup');

const { pool, initDb } = require('./db');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

app.set('wss', wss);

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use((req, _res, next) => { console.log(new Date().toISOString(), req.method, req.path); next(); });
app.get(['/', '/index.html'], createCompressedIndexHandler(
  path.join(__dirname, 'public', 'index.html'), { transform: stripInlineExcel }
));
const excelBundlePath = require.resolve('xlsx/dist/xlsx.full.min.js');
app.get('/assets/xlsx-0.18.5.min.js', createCompressedIndexHandler(excelBundlePath, { contentType: 'js' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/ping', (_req, res) => res.json({ pong: Date.now() }));
// The uploaded workbook preview is isolated from shift data and is never
// available in a published deployment (generated-artifacts is not deployed).
app.get('/api/dev/process-preview', (_req, res) => {
  if (process.env.REPLIT_DEPLOYMENT === '1' || process.env.NODE_ENV === 'production') {
    return res.status(404).json({error:'Not found'});
  }
  const previewFile = path.join(__dirname, '../generated-artifacts/process-preview.json');
  if (!fs.existsSync(previewFile)) return res.status(404).json({error:'Тестовый файл не подготовлен'});
  res.set('Cache-Control', 'no-store');
  res.sendFile(previewFile);
});
app.use('/api/shifts',    require('./routes/shifts'));
app.use('/api/employees', require('./routes/employees'));
app.use('/api/techcards', require('./routes/techcards'));
app.use('/api/config',    require('./routes/config'));
app.use('/api/precut',    require('./routes/precut'));
app.use('/api/quality',  require('./routes/quality'));
app.use('/api/acts',     require('./routes/acts'));
app.use('/api/prorabotki', require('./routes/prorabotki'));
app.use('/api/technologist-tasks', require('./routes/technologist-tasks'));
app.use('/api/raw-material',      require('./routes/raw-material'));
app.use('/api/ready-food',        require('./routes/ready-food'));
const objectStorage = require('./lib/objectStorage');
app.get('/uploads/:filename', async (req, res) => {
  const filename = path.basename(req.params.filename);
  try {
    const ok = await objectStorage.streamObject(filename, res);
    if (ok) return;
  } catch (err) {
    console.error('Object storage error:', err.message);
  }
  const localPath = path.join(__dirname, 'uploads', filename);
  if (fs.existsSync(localPath)) return res.sendFile(localPath);
  res.status(404).json({ error: 'Файл не найден' });
});

app.get('/api/shops', async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT name FROM shops ORDER BY sort_order');
    res.json({ shops: rows.map(r => r.name) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function attachWebSocketUpgrade(httpServer) {
  httpServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit('connection', ws, req);
    });
  });
}
attachWebSocketUpgrade(server);

const PORT = process.env.PORT || 3000;
server.keepAliveTimeout = 5000;

// Ежедневная запись в "Передача с кухни на СКЛАД" на следующий день работ, в 15:00 МСК.
let appendToKitchenTransfer;
try { ({ appendToKitchenTransfer } = require('./lib/kitchen-transfer-sheet')); } catch {}

function scheduleNoonTransferSync() {
  // Включается отдельно для продовой среды.
  if (process.env.DH_NOON_TRANSFER_SYNC_ENABLED !== 'true') {
    console.log('[noon-transfer] Автоматическая запись в 15:00 МСК отключена');
    return;
  }
  const now = new Date();
  // Москва UTC+3: 15:00 МСК всегда соответствует 12:00 UTC.
  // Не зависим от TZ сервера, в том числе при определении дня работ.
  const moscowToday = new Date(now.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const next = new Date(`${moscowToday}T12:00:00.000Z`);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  // Работы за 15 октября уже перенесли вручную. Первый запуск нового
  // ежедневного расписания — 17 октября в 15:00 МСК, за работы 16 октября.
  const firstRun = new Date('2026-10-17T12:00:00.000Z');
  if (next < firstRun) next.setTime(firstRun.getTime());
  const delay = next - now;
  setTimeout(async () => {
    // Дата работ — предыдущий календарный день, а не дата сохранения.
    const workDate = new Date(next);
    workDate.setUTCDate(workDate.getUTCDate() - 1);
    const date = workDate.toISOString().slice(0, 10);
    console.log(`[noon-transfer] Запуск записи передачи за ${date}`);
    try {
      if (appendToKitchenTransfer && process.env.GOOGLE_CREDENTIALS_JSON) {
        // Берём актуальные данные из БД
        const { rows: storageRows } = await pool.query(
          `SELECT d.item_id, i.name, d.to_kitchen, d.label_date, d.to_kitchen_excess, d.label_date_excess
           FROM shift_dh_storage d LEFT JOIN items i ON i.item_id=d.item_id
           WHERE d.shift_date=$1`,
          [date]
        );
        if (storageRows.length > 0) {
          // Получаем названия позиций
          const { rows: shiftRow } = await pool.query('SELECT extra_json FROM shifts WHERE date=$1', [date]);
          const nameMap = {};
          let sourceRows = null;
          if (shiftRow.length > 0) {
            // Добавляем ручные позиции
            try {
              const extra = JSON.parse(shiftRow[0].extra_json || '{}');
              if (Array.isArray(extra.dhDistributionRows)) sourceRows = extra.dhDistributionRows;
              (extra.manualDhItems || []).forEach(m => {
                const id = String(m.id || m.uid);
                if (m.name) nameMap[id] = m.name;
              });
            } catch {
              throw new Error('Не удалось прочитать сохранённые даты наклеек; передача не записана');
            }
          }
          const items = storageRows.map(r => ({
            item_id: r.item_id,
            name: nameMap[String(r.item_id)] || r.name,
            to_kitchen: r.to_kitchen,
            label_date: r.label_date,
            to_kitchen_excess: r.to_kitchen_excess,
            label_date_excess: r.label_date_excess,
          }));
          const res = await appendToKitchenTransfer(sourceRows || items, date, {sourceMode:!!sourceRows});
          console.log(`[noon-transfer] Завершено: appended=${res.appended}, updated=${res.updated}`);
        } else {
          console.log(`[noon-transfer] Нет данных распределения за ${date}`);
        }
      }
    } catch (e) {
      console.error('[noon-transfer] Ошибка:', e.message);
    }
    scheduleNoonTransferSync();
  }, delay);
  console.log(`[noon-transfer] Следующий запуск в 15:00 МСК (${next.toISOString()}, через ${Math.round(delay / 60000)} мин)`);
}

// Выгрузка фактов текущего дня в первый файл ВХ в 23:40 МСК (20:40 UTC).
function scheduleNightlySync() {
  const now = new Date();
  const moscowToday = new Date(now.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const next = new Date(`${moscowToday}T20:40:00.000Z`);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  const delay = next - now;
  setTimeout(async () => {
    // Use the scheduled Moscow work day, even if the callback runs late.
    const today = new Date(next.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    console.log(`[nightly-sync] Запуск синхронизации фактов за ${today}`);
    try {
      const { syncFactsToSheet } = require('./routes/shifts');
      if (syncFactsToSheet) {
        const { rows: [shift] } = await pool.query(
          'SELECT date FROM shifts WHERE date=$1', [today]);
        if (shift) {
          const res = await pool.query(
            'SELECT station_key, item_id, line_idx, value FROM shift_facts_n WHERE shift_date=$1', [today]);
          const facts = {};
          for (const r of res.rows)
            facts[`${r.station_key}-${r.item_id}-pl-${r.line_idx}`] = r.value;
          await syncFactsToSheet(today, facts);
          console.log(`[nightly-sync] Завершено`);
        } else {
          console.log(`[nightly-sync] Смена за ${today} не найдена`);
        }
      }
    } catch (e) {
      console.error('[nightly-sync] Ошибка:', e.message);
    }
    scheduleNightlySync(); // планируем следующую ночь
  }, delay);
  console.log(`[nightly-sync] Следующий запуск в 23:40 МСК (${next.toISOString()}, через ${Math.round(delay/60000)} мин)`);
}

initDb()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`Kitchen server running on http://localhost:${PORT}`);
      scheduleNightlySync();
      scheduleNoonTransferSync();
      const fallbackPort = Number(process.env.DEV_FALLBACK_PORT);
      if (Number.isInteger(fallbackPort) && fallbackPort > 0 && fallbackPort !== Number(PORT)) {
        const fallbackServer = http.createServer(app);
        attachWebSocketUpgrade(fallbackServer);
        fallbackServer.listen(fallbackPort, () => {
          console.log(`Development fallback listening on http://localhost:${fallbackPort}`);
        });
      }
    });
  })
  .catch(err => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
