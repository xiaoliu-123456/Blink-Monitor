const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('blinkAPI', {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setSetting: (key, value) => ipcRenderer.invoke('set-setting', key, value),
  statsAdd: (delta) => ipcRenderer.invoke('stats-add', delta),
  statsGet: () => ipcRenderer.invoke('stats-get'),
  statsClear: () => ipcRenderer.invoke('stats-clear'),
  exportCsv: () => ipcRenderer.invoke('export-csv'),
  getIdleTime: () => ipcRenderer.invoke('get-idle-time'),
  onAwayState: (cb) => ipcRenderer.on('away-state', (_ev, away) => cb(away)),
  onToggleMonitor: (cb) => ipcRenderer.on('toggle-monitor', () => cb())
});
