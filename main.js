const {
  app, BrowserWindow, protocol, session, ipcMain,
  Tray, Menu, nativeImage, powerMonitor, dialog, Notification
} = require('electron');
const path = require('path');
const fs = require('fs');

protocol.registerSchemesAsPrivileged([
  { scheme: 'blink', privileges: { secure: true, standard: true, supportFetchAPI: true } }
]);

app.commandLine.appendSwitch('disable-gpu-sandbox');
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch('disable-features', 'Translate,BackForwardCache,MediaRouter,CalculateNativeWinOcclusion');

if (process.env.BLINK_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.BLINK_DEBUG_PORT);
}

const TEST_HIDDEN = process.env.BLINK_TEST === '1';
const singleInstanceOk = TEST_HIDDEN || app.requestSingleInstanceLock();

let win = null;
let tray = null;
let trayNotified = false;
let isQuitting = false;
let idleTimer = null;
let idleAway = false;
const SETTINGS = path.join(__dirname, 'settings.json');
const STATS = path.join(__dirname, 'stats.json');
const AWAY_SECONDS = 120;
const DEFAULTS = {
  alwaysOnTop: false, breakRemind: false, breakInterval: 45,
  closeToTray: true, autoPauseAway: true, cameraId: ''
};

function readSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
    return Object.assign({}, DEFAULTS, {
      alwaysOnTop: !!j.alwaysOnTop,
      breakRemind: !!j.breakRemind,
      breakInterval: [20, 30, 45, 60].includes(j.breakInterval) ? j.breakInterval : 45,
      closeToTray: j.closeToTray !== false,
      autoPauseAway: j.autoPauseAway !== false,
      cameraId: typeof j.cameraId === 'string' ? j.cameraId : ''
    });
  } catch (e) {
    return Object.assign({}, DEFAULTS);
  }
}
const settings = readSettings();
function saveSettings() {
  try { fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2), 'utf8'); } catch (e) {}
}

/* ---------------- 每日用眼统计（本机 stats.json） ---------------- */
function pad2(n) { return String(n).padStart(2, '0'); }
function dayKeyOf(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function readStats() {
  try {
    const j = JSON.parse(fs.readFileSync(STATS, 'utf8'));
    if (j && typeof j === 'object' && j.days && typeof j.days === 'object') return j;
  } catch (e) {}
  return { version: 1, days: {} };
}
function writeStats(s) {
  try { fs.writeFileSync(STATS, JSON.stringify(s), 'utf8'); } catch (e) {}
}
ipcMain.handle('stats-add', (_ev, delta) => {
  if (!delta || typeof delta !== 'object') return { ok: false };
  const day = String(delta.day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { ok: false };
  const s = readStats();
  const d = s.days[day] || (s.days[day] = { blinks: 0, complete: 0, seconds: 0, lowMinutes: 0, oriSum: 0, oriN: 0 });
  d.blinks += Math.max(0, Number(delta.blinks) || 0);
  d.complete += Math.max(0, Number(delta.complete) || 0);
  d.seconds += Math.max(0, Number(delta.seconds) || 0);
  d.lowMinutes += Math.max(0, Number(delta.lowMinutes) || 0);
  d.oriSum += Math.max(0, Number(delta.oriSum) || 0);
  d.oriN += Math.max(0, Number(delta.oriN) || 0);
  // 只保留最近 400 天，避免文件无限增长
  const keys = Object.keys(s.days).sort();
  while (keys.length > 400) delete s.days[keys.shift()];
  writeStats(s);
  return { ok: true };
});
ipcMain.handle('stats-get', () => readStats());
ipcMain.handle('stats-clear', () => {
  writeStats({ version: 1, days: {} });
  return { ok: true };
});

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function buildCsv() {
  const s = readStats();
  const keys = Object.keys(s.days).sort();
  const rows = [['日期', '眨眼次数', '监测分钟', '平均次数/分', '完整眨眼比例', '偏少分钟数', '节律指数']];
  for (const k of keys) {
    const d = s.days[k] || {};
    const mins = (d.seconds || 0) / 60;
    const rate = mins >= 0.5 ? ((d.blinks || 0) / mins).toFixed(1) : '';
    const comp = d.blinks ? Math.round((d.complete || 0) / d.blinks * 100) + '%' : '';
    const ori = d.oriN ? Math.round(d.oriSum / d.oriN) : '';
    rows.push([k, d.blinks || 0, Math.round(mins), rate, comp, d.lowMinutes || 0, ori]);
  }
  return '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
ipcMain.handle('export-csv', async () => {
  const csv = buildCsv();
  let target = process.env.BLINK_EXPORT_PATH || '';
  if (!target) {
    const r = await dialog.showSaveDialog(win, {
      title: '导出用眼记录',
      defaultPath: 'blink-history-' + dayKeyOf(new Date()) + '.csv',
      filters: [{ name: 'CSV 表格', extensions: ['csv'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    target = r.filePath;
  }
  try {
    fs.writeFileSync(target, csv, 'utf8');
    return { ok: true, path: target, days: Object.keys(readStats().days).length };
  } catch (e) {
    return { ok: false, error: e.message || '写入失败' };
  }
});

ipcMain.handle('get-settings', () => Object.assign({}, settings));
ipcMain.handle('set-setting', (_ev, key, value) => {
  if (key === 'alwaysOnTop') {
    settings.alwaysOnTop = !!value;
    if (win && !win.isDestroyed()) win.setAlwaysOnTop(settings.alwaysOnTop);
  } else if (key === 'breakRemind') {
    settings.breakRemind = !!value;
  } else if (key === 'breakInterval') {
    settings.breakInterval = [20, 30, 45, 60].includes(value) ? value : 45;
  } else if (key === 'closeToTray') {
    settings.closeToTray = !!value;
  } else if (key === 'autoPauseAway') {
    settings.autoPauseAway = !!value;
    if (settings.autoPauseAway && win && !win.isDestroyed()) {
      win.webContents.send('away-state', idleAway);
    }
  } else if (key === 'cameraId') {
    settings.cameraId = String(value || '');
  }
  saveSettings();
  return Object.assign({}, settings);
});
/* ---------------- 托盘常驻 / 离开检测 ---------------- */
function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function buildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主界面', click: showWindow },
    { label: '暂停 / 继续监测', click: () => { if (win && !win.isDestroyed()) win.webContents.send('toggle-monitor'); } },
    { type: 'separator' },
    { label: '退出眨眼小监测', click: () => { isQuitting = true; app.quit(); } }
  ]));
}

function createTray() {
  if (tray || TEST_HIDDEN) return;
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
    if (icon.isEmpty()) return;
    tray = new Tray(icon);
    tray.setToolTip('眨眼小监测');
    buildTrayMenu();
    tray.on('click', showWindow);
  } catch (e) {
    console.error('create tray failed:', e);
  }
}

ipcMain.handle('get-idle-time', () => {
  try { return powerMonitor.getSystemIdleTime(); } catch (e) { return 0; }
});

function startIdleWatch() {
  if (idleTimer) return;
  idleTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    let idle = 0;
    try { idle = powerMonitor.getSystemIdleTime(); } catch (e) { return; }
    const away = idle >= AWAY_SECONDS;
    if (away !== idleAway) {
      idleAway = away;
      if (settings.autoPauseAway) win.webContents.send('away-state', away);
    }
  }, 5000);
}

/* ---------------- 窗口 ---------------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 900,
    minWidth: 960,
    minHeight: 720,
    title: '眨眼小监测',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    backgroundColor: '#f7f6f3',
    autoHideMenuBar: true,
    show: !TEST_HIDDEN,
    alwaysOnTop: TEST_HIDDEN ? false : settings.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  win.on('close', (e) => {
    if (!isQuitting && settings.closeToTray && !TEST_HIDDEN) {
      e.preventDefault();
      win.hide();
      if (!trayNotified && Notification.isSupported()) {
        trayNotified = true;
        try {
          new Notification({
            title: '眨眼小监测',
            body: '已收进托盘，仍在后台安静待命；右键托盘图标可以退出。',
            silent: true
          }).show();
        } catch (err) {}
      }
    }
  });
  win.on('closed', () => { win = null; });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media');
  });
  win.loadURL('blink://app/index.html');
}

if (!singleInstanceOk) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(() => {
    try { app.setAppUserModelId('com.blinkmonitor.app'); } catch (e) {}
    protocol.registerFileProtocol('blink', (request, callback) => {
      const rel = decodeURIComponent(request.url.replace('blink://app/', '').split('?')[0]);
      callback({ path: path.join(__dirname, rel) });
    });
    createWindow();
    createTray();
    startIdleWatch();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('window-all-closed', () => {
  app.quit();
});
