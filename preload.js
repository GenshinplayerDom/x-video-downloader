/* ============================================================
 * X 视频下载器 · preload.js（渲染进程桥）
 * 只暴露最小能力：设置、解析、下载控制、历史、系统打开。
 * ============================================================ */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('xvd', {
  isElectron: true,
  platform: process.platform,
  settingsGet: function () { return ipcRenderer.invoke('xvd:settings-get'); },
  settingsSet: function (patch) { return ipcRenderer.invoke('xvd:settings-set', patch || {}); },
  chooseDir: function () { return ipcRenderer.invoke('xvd:choose-dir'); },
  openDir: function () { return ipcRenderer.invoke('xvd:open-dir'); },
  reveal: function (p) { return ipcRenderer.invoke('xvd:reveal', p); },
  openFile: function (p) { return ipcRenderer.invoke('xvd:open-file', p); },
  parse: function (input) { return ipcRenderer.invoke('xvd:parse', input); },
  history: function () { return ipcRenderer.invoke('xvd:history'); },
  historyClear: function () { return ipcRenderer.invoke('xvd:history-clear'); },
  historyRemove: function (id) { return ipcRenderer.invoke('xvd:history-remove', id); },
  downloadAdd: function (cfg) { return ipcRenderer.invoke('xvd:dl-add', cfg || {}); },
  downloadPause: function (id) { return ipcRenderer.invoke('xvd:dl-pause', id); },
  downloadResume: function (id) { return ipcRenderer.invoke('xvd:dl-resume', id); },
  downloadCancel: function (id) { return ipcRenderer.invoke('xvd:dl-cancel', id); },
  downloadList: function () { return ipcRenderer.invoke('xvd:dl-list'); },
  downloadClearDone: function () { return ipcRenderer.invoke('xvd:dl-clear-done'); },
  downloadRemove: function (id) { return ipcRenderer.invoke('xvd:dl-remove', id); },
  onDownloadUpdate: function (cb) {
    const handler = function (event, data) { cb(data); };
    ipcRenderer.on('xvd:dl-update', handler);
    return function () { ipcRenderer.removeListener('xvd:dl-update', handler); };
  }
});
