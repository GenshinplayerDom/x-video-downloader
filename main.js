/* ============================================================
 * X 视频下载器 · 主进程
 * - 设置 / 历史记录持久化（userData 目录）
 * - 代理：跟随系统 / 直连 / 自定义 HTTP(S)·SOCKS5
 * - 推文解析：api.fxtwitter.com 优先，官方 syndication 兜底
 * - 下载：分片并发（Range）+ 暂停 / 续传 / 取消，单文件任务队列
 * ============================================================ */
'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, session, net } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
if (process.env.XVD_USER_DATA) { try { app.setPath('userData', process.env.XVD_USER_DATA); } catch (e) { } }
const core = require('./lib/core');
const extractTweetId = core.extractTweetId;
const syndicationToken = core.syndicationToken;
const fromFx = core.fromFx;
const fromSyndication = core.fromSyndication;
const safeName = core.safeName;
const naming = require('./lib/naming');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const API_FX = process.env.XVD_API_FX || 'https://api.fxtwitter.com';
const API_VX = process.env.XVD_API_VX || 'https://api.vxtwitter.com';
const API_SYND = process.env.XVD_API_SYND || 'https://cdn.syndication.twimg.com';

let win = null;
let settings = null;
let history = [];
const downloads = new Map();
let downloadSeq = 0;
const running = new Set();

function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ---------------- 基础路径与 JSON 存储 ---------------- */
function dataDir() { return app.getPath('userData'); }
function settingsFile() { return path.join(dataDir(), 'settings.json'); }
function historyFile() { return path.join(dataDir(), 'history.json'); }

function defaultSettings() {
  return {
    downloadDir: process.env.XVD_DOWNLOAD_DIR || path.join(app.getPath('downloads'), 'X视频'),
    concurrency: 3,
    threads: 4,
    proxyMode: 'system',
    proxyUrl: '',
    apiSource: 'auto',
    nameWithId: false,
    theme: 'dark'
  };
}

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    settings = Object.assign(defaultSettings(), raw || {});
  } catch (e) {
    settings = defaultSettings();
  }
  if (!settings.downloadDir) settings.downloadDir = defaultSettings().downloadDir;
  return settings;
}

function saveSettings(next) {
  settings = Object.assign(defaultSettings(), settings || {}, next || {});
  try { fs.mkdirSync(dataDir(), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch (e) { }
  applyProxy();
  return settings;
}

function loadHistory() {
  try { history = JSON.parse(fs.readFileSync(historyFile(), 'utf8')) || []; } catch (e) { history = []; }
  if (!Array.isArray(history)) history = [];
  // 旧版本把任务序号（t1、t2…）当记录 ID，重启后新旧记录会重号，
  // 删一条会连带删掉同号的其他记录。这里给重复 / 缺失的补上唯一 ID。
  const seen = new Set();
  let repaired = false;
  history.forEach(function (rec) {
    if (!rec || typeof rec !== 'object') return;
    if (!rec.id || seen.has(rec.id)) { rec.id = core.makeRecordId(); repaired = true; }
    seen.add(rec.id);
  });
  if (repaired) saveHistory();
  return history;
}

function saveHistory() {
  try { fs.mkdirSync(dataDir(), { recursive: true }); fs.writeFileSync(historyFile(), JSON.stringify(history.slice(0, 200), null, 2)); } catch (e) { }
}

function applyProxy() {
  const s = settings || defaultSettings();
  try {
    if (s.proxyMode === 'direct') session.defaultSession.setProxy({ mode: 'direct' });
    else if (s.proxyMode === 'custom' && s.proxyUrl) session.defaultSession.setProxy({ proxyRules: s.proxyUrl, proxyBypassRules: '<local>' });
    else session.defaultSession.setProxy({ mode: 'system' });
  } catch (e) { }
}

/* ---------------- 推文链接解析 ---------------- */
function withTimeout(ms) {
  try { return AbortSignal.timeout(ms); } catch (e) { return undefined; }
}

async function getJson(url) {
  const res = await net.fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: withTimeout(12000)
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { }
  return { ok: res.ok, status: res.status, data, text };
}

async function parseTweet(input) {
  const id = extractTweetId(input);
  if (!id) {
    const err = new Error('没有识别到推文 ID：请粘贴 x.com / twitter.com 的 /status/链接，或直接输入推文数字 ID');
    err.code = 'BAD_LINK';
    throw err;
  }
  const source = (settings && settings.apiSource) || 'auto';
  const attempt = [];
  if (source === 'auto' || source === 'fxtwitter') attempt.push({ name: 'fxtwitter', run: async () => fromFx((await getJson(API_FX + '/status/' + id)).data) });
  if (source === 'auto' || source === 'syndication') {
    attempt.push({
      name: 'syndication', run: async () => {
        const r = await getJson(API_SYND + '/tweet-result?id=' + id + '&lang=en&token=' + syndicationToken(id));
        return fromSyndication(r.data);
      }
    });
  }
  if (source === 'auto' && attempt.length) {
    attempt.push({ name: 'vxtwitter', run: async () => fromFx((await getJson(API_VX + '/Twitter/status/' + id)).data) });
  }
  let lastErr = null;
  for (const a of attempt) {
    try {
      const t = await a.run();
      if (t) return t;
      lastErr = new Error(a.name + ' 没有返回可解析的数据');
    } catch (e) {
      lastErr = e;
    }
  }
  const err = new Error('解析失败：推文可能已删除、受限，或当前网络需要代理。' + (lastErr ? '（' + (lastErr.message || '') + '）' : ''));
  err.code = 'PARSE_FAIL';
  throw err;
}

/* ---------------- 下载任务 ---------------- */
// 已分配但尚未落盘的文件名，防止并发任务在同一目录抢到同一个名字
const reservedPaths = new Set();

function uniquePath(dir, filename) {
  return naming.uniquePath(dir, filename, reservedPaths);
}

// 任务结束（成功 / 失败 / 取消）后释放文件名预留：
// 否则失败一次之后，同一条推文再下载就会莫名带上 " (1)" 后缀。
function releasePath(p) {
  if (p) reservedPaths.delete(p);
}

function emit(id, patch) {
  if (!win || win.isDestroyed()) return;
  const task = downloads.get(id);
  const payload = Object.assign({ id }, task ? {
    filename: task.filename,
    path: task.path,
    total: task.total,
    received: task.received,
    status: task.status,
    error: task.error,
    tweetId: task.tweetId,
    title: task.title,
    thumb: task.thumb
  } : {}, patch || {});
  win.webContents.send('xvd:dl-update', payload);
}

class DownloadTask {
  constructor(cfg) {
    this.id = cfg.id;
    this.url = cfg.url;
    this.dir = cfg.dir;
    this.filename = cfg.filename;
    this.tweetId = cfg.tweetId || '';
    this.title = cfg.title || '';
    this.thumb = cfg.thumb || '';
    this.threads = Math.max(1, Math.min(8, Number(cfg.threads) || 4));
    this.path = '';
    this.total = 0;
    this.received = 0;
    this.status = 'queued';
    this.error = '';
    this.parts = [];
    this.controllers = new Set();
    this.paused = false;
    this.cancelled = false;
    this.lastEmit = 0;
    this.lastBytes = 0;
    this.lastTime = Date.now();
    this.speed = 0;
    this.tmpDir = '';
  }

  headers(extra) {
    return Object.assign({
      'user-agent': UA,
      accept: '*/*'
    }, extra || {});
  }

  tick(force) {
    const now = Date.now();
    const dt = now - this.lastTime;
    if (dt > 500) {
      const delta = this.received - this.lastBytes;
      this.speed = Math.max(0, Math.round(delta / (dt / 1000)));
      this.lastBytes = this.received;
      this.lastTime = now;
    }
    if (force || now - this.lastEmit > 250) {
      this.lastEmit = now;
      emit(this.id, { speed: this.speed, total: this.total, received: this.received, status: this.status, error: this.error });
    }
  }

  async probeOnce() {
    const res = await net.fetch(this.url, { headers: this.headers({ range: 'bytes=0-0' }), signal: withTimeout(15000) });
    const cr = res.headers.get('content-range') || '';
    const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(cr);
    try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) { }
    if (res.status === 206 && m) return Number(m[1]) || 0;
    const len = Number(res.headers.get('content-length')) || 0;
    return res.status === 206 ? len : (len || 0);
  }

  // 探测也要重试：CDN 抖动时一次探测失败，整个任务会在还没开始拉流时就报错
  async probe() {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.paused || this.cancelled) throw new Error('已取消');
      try {
        return await this.probeOnce();
      } catch (e) {
        lastError = e;
        if (attempt < 2) await delay(400 * Math.pow(2, attempt));
      }
    }
    const err = new Error('无法获取文件大小：' + ((lastError && lastError.message) || '网络不可用'));
    err.code = 'PROBE_FAIL';
    throw err;
  }

  async fetchRange(start, end, round) {
    const ctrl = new AbortController();
    this.controllers.add(ctrl);
    try {
      return await net.fetch(this.url, {
        headers: this.headers({ range: 'bytes=' + start + '-' + end }),
        signal: ctrl.signal
      });
    } finally {
      this.controllers.delete(ctrl);
    }
  }

  // 一次分片请求：从 part.got 继续拉到分片末尾。网络中断时把已收字节留在 part.got 里，
  // 由上层重试接着拉，不会因为一次抖动就丢掉整个分片甚至整个任务。
  async chunkOnce(part, tmp) {
    while (part.got < part.size) {
      if (this.paused || this.cancelled) return;
      const start = part.start + part.got;
      const end = part.start + part.size - 1;
      const res = await this.fetchRange(start, end, 0);
      if (res.status === 416 && part.got >= part.size) return;
      if (!res.ok) throw new Error('分片请求失败（HTTP ' + res.status + '）');
      const reader = res.body.getReader();
      const out = fs.createWriteStream(tmp, { flags: part.got === 0 ? 'w' : 'a' });
      let writeError = null;
      out.on('error', function (e) { writeError = e; });
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (this.paused || this.cancelled) {
            try { await reader.cancel(); } catch (e) { }
            break;
          }
          const buf = Buffer.from(value);
          part.got += buf.length;
          this.received += buf.length;
          const ok = out.write(buf);
          if (!ok) await new Promise(function (r) { out.once('drain', r); });
          if (writeError) throw writeError;
          this.tick();
        }
      } finally {
        await new Promise(function (r) { out.end(r); });
      }
      if (writeError) throw writeError;
      if (this.paused || this.cancelled) return;
    }
  }

  // 分片重试：连接中断 / 5xx / 超时都按指数退避重试 3 次，仍失败才让任务失败
  async partLoop(part, round) {
    const tmp = path.join(this.tmpDir, 'part' + part.index + '.tmp');
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.chunkOnce(part, tmp);
        return;
      } catch (e) {
        if (this.paused || this.cancelled) return;
        lastError = e;
        if (attempt < 2) await delay(400 * Math.pow(2, attempt));
      }
    }
    throw lastError;
  }

  // 单连接下载（服务器不支持分段时使用）；暂停 / 断线后都从已收字节继续
  async singleOnce(tmp) {
    if (this.paused || this.cancelled) return;
    const res = await this.fetchRange(this.received, '', 0);
    if (!res.ok && res.status !== 206) throw new Error('下载请求失败（HTTP ' + res.status + '）');
    const reader = res.body.getReader();
    const out = fs.createWriteStream(tmp, { flags: this.received === 0 ? 'w' : 'a' });
    let writeError = null;
    out.on('error', function (e) { writeError = e; });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (this.paused || this.cancelled) { try { await reader.cancel(); } catch (e) { } break; }
        const buf = Buffer.from(value);
        this.received += buf.length;
        const writable = out.write(buf);
        if (!writable) await new Promise(function (r) { out.once('drain', r); });
        if (writeError) throw writeError;
        this.tick();
      }
    } finally {
      await new Promise(function (r) { out.end(r); });
    }
    if (writeError) throw writeError;
  }

  async singleLoop() {
    const tmp = path.join(this.tmpDir, 'single.tmp');
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.singleOnce(tmp);
        return;
      } catch (e) {
        if (this.paused || this.cancelled) return;
        lastError = e;
        if (attempt < 2) await delay(400 * Math.pow(2, attempt));
      }
    }
    throw lastError;
  }

  async mergeParts() {
    const dest = fs.createWriteStream(this.path);
    for (const part of this.parts) {
      const src = path.join(this.tmpDir, 'part' + part.index + '.tmp');
      await new Promise(function (resolve, reject) {
        const rs = fs.createReadStream(src);
        rs.on('error', reject);
        rs.on('end', resolve);
        rs.pipe(dest, { end: false });
      });
    }
    await new Promise(function (r) { dest.end(r); });
  }

  async start() {
    this.status = 'downloading';
    this.error = '';
    try {
      // 首次启动才做探测与分片规划；暂停后续跑直接复用已下载的分片进度
      if (!this.tmpDir) {
        fs.mkdirSync(this.dir, { recursive: true });
        this.path = uniquePath(this.dir, this.filename);
        this.tmpDir = path.join(this.dir, '.xvd-tmp-' + this.id);
        fs.mkdirSync(this.tmpDir, { recursive: true });
        this.total = await this.probe();
        const chunked = this.total > 6 * 1024 * 1024 && this.threads > 1;
        checkDiskSpace(this.dir, this.total, chunked);
        const useChunks = chunked;
        if (useChunks) {
          const n = Math.min(this.threads, Math.max(2, Math.ceil(this.total / (3 * 1024 * 1024))));
          const chunk = Math.floor(this.total / n);
          for (let i = 0; i < n; i += 1) {
            const start = i * chunk;
            const end = i === n - 1 ? this.total - 1 : (i + 1) * chunk - 1;
            this.parts.push({ index: i, start: start, size: end - start + 1, got: 0 });
          }
        }
      }
      if (this.parts.length) await Promise.all(this.parts.map((p) => this.partLoop(p, 0)));
      else await this.singleLoop();
      if (this.paused) { this.status = 'paused'; this.tick(true); return; }
      if (this.cancelled) { this.status = 'cancelled'; this.tick(true); cleanupDir(this.tmpDir); releasePath(this.path); return; }
      if (this.total && this.received < this.total) throw new Error('下载不完整（' + this.received + '/' + this.total + ' 字节）');
      if (!this.total) this.total = this.received;
      if (this.parts.length) await this.mergeParts();
      else await fsp.rename(path.join(this.tmpDir, 'single.tmp'), this.path);
      const size = (await fsp.stat(this.path)).size;
      this.status = 'done';
      this.total = size;
      this.received = size;
      this.speed = 0;
      this.tick(true);
      cleanupDir(this.tmpDir);
      releasePath(this.path);
      addHistory({
        id: core.makeRecordId(),
        tweetId: this.tweetId,
        title: this.title,
        filename: path.basename(this.path),
        path: this.path,
        size: size,
        thumb: this.thumb,
        at: Date.now(),
        url: this.url
      });
    } catch (e) {
      if (this.cancelled) { this.status = 'cancelled'; this.error = ''; }
      else if (this.paused) { this.status = 'paused'; }
      else { this.status = 'error'; this.error = friendlyError(e); }
      this.speed = 0;
      this.tick(true);
      if (this.status === 'error') { cleanupDir(this.tmpDir); releasePath(this.path); }
    }
  }

  pause() {
    if (!['queued', 'downloading'].includes(this.status)) return;
    this.paused = true;
    this.status = 'paused';
    this.abortAll();
    this.tick(true);
  }

  resume() {
    if (this.status !== 'paused') return;
    this.paused = false;
    this.status = 'queued';
    this.tick(true);
    pump();
  }

  cancel() {
    if (['done', 'error', 'cancelled'].includes(this.status)) return;
    this.cancelled = true;
    this.abortAll();
    this.status = 'cancelled';
    this.tick(true);
    // 仍在跑的 start() 会在中断后自行清理；没有跑到一半的任务（排队 / 已暂停）就地清理，
    // 避免在写流尚未关闭时删目录（Windows 上会 EBUSY 留下残骸）
    if (!running.has(this.id)) { cleanupDir(this.tmpDir); releasePath(this.path); }
  }

  abortAll() {
    this.controllers.forEach(function (c) { try { c.abort(); } catch (e) { } });
    this.controllers.clear();
  }
}

function cleanupDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
}

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v >= 1073741824) return (v / 1073741824).toFixed(1) + ' GB';
  if (v >= 1048576) return (v / 1048576).toFixed(0) + ' MB';
  return Math.max(1, Math.round(v / 1024)) + ' KB';
}

function freeBytes(dir) {
  try { const st = fs.statfsSync(dir); return Number(st.bavail) * Number(st.bsize); } catch (e) { return Infinity; }
}

// 下载前磁盘预检：分片模式下磁盘上会同时存在「分片总大小」和「合并后的完整文件」，
// 按 2.1 倍预留；单分片走 rename，只需 1.1 倍。宁可提前拒绝，也别下到 90% 才写满。
function checkDiskSpace(dir, total, chunked) {
  if (!total) return;
  const need = Math.ceil(total * (chunked ? 2.1 : 1.1));
  const free = freeBytes(dir);
  if (Number.isFinite(free) && free < need) {
    const err = new Error('磁盘空间不足：这次下载预计需要 ' + fmtSize(need) + '，当前目录只剩 ' + fmtSize(free) + '。请清理空间或更换下载目录。');
    err.code = 'ENOSPC';
    throw err;
  }
}

function friendlyError(e) {
  const msg = (e && e.message) || '下载失败';
  if ((e && e.code === 'ENOSPC') || /ENOSPC|no space left/i.test(msg)) return /磁盘空间不足/.test(msg) ? msg : '磁盘空间不足，写入失败：请清理空间或更换下载目录后重试';
  if ((e && e.code === 'EACCES') || /EACCES|permission denied/i.test(msg)) return '没有写入权限：请更换下载目录，或用管理员身份运行';
  return msg;
}

function pump() {
  const limit = Math.max(1, Math.min(8, Number(settings && settings.concurrency) || 3));
  for (const task of downloads.values()) {
    if (running.size >= limit) break;
    if (task.status === 'queued' && !running.has(task.id) && !task.paused && !task.cancelled) {
      running.add(task.id);
      task.start().finally(function () {
        running.delete(task.id);
        pump();
      });
    }
  }
}

function addDownload(cfg) {
  const id = 't' + (++downloadSeq);
  const task = new DownloadTask(Object.assign({ id }, cfg));
  downloads.set(id, task);
  emit(id);
  setTimeout(pump, 0);
  return { id };
}

/* ---------------- 历史 ---------------- */
function addHistory(rec) {
  history.unshift(rec);
  history = history.slice(0, 200);
  saveHistory();
}

/* ---------------- 窗口 ---------------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#0b0f14',
    title: 'X 视频下载器',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.loadFile('index.html');
  win.on('closed', function () { win = null; });
}

/* ---------------- IPC ---------------- */
function ok(payload) { return Object.assign({ ok: true }, payload || {}); }
function fail(message, code) { return { ok: false, error: String(message || '操作失败'), code: code || '' }; }

ipcMain.handle('xvd:settings-get', function () { return ok({ settings: settings, dataDir: dataDir() }); });
ipcMain.handle('xvd:settings-set', function (e, patch) {
  saveSettings(patch || {});
  return ok({ settings: settings });
});
ipcMain.handle('xvd:choose-dir', async function () {
  const r = await dialog.showOpenDialog(win, {
    title: '选择下载目录',
    defaultPath: settings.downloadDir || app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths.length) return fail('已取消选择', 'CANCEL');
  saveSettings({ downloadDir: r.filePaths[0] });
  return ok({ settings: settings, dir: r.filePaths[0] });
});
ipcMain.handle('xvd:open-dir', async function () {
  const dir = settings.downloadDir;
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { }
  await shell.openPath(dir);
  return ok({});
});
ipcMain.handle('xvd:reveal', async function (e, p) {
  if (!p) return fail('路径为空');
  shell.showItemInFolder(String(p));
  return ok({});
});
ipcMain.handle('xvd:open-file', async function (e, p) {
  if (!p) return fail('路径为空');
  const err = await shell.openPath(String(p));
  return err ? fail(err) : ok({});
});
ipcMain.handle('xvd:parse', async function (e, input) {
  try { const tweet = await parseTweet(input); return ok({ tweet: tweet }); }
  catch (err) { return fail((err && err.message) || '解析失败', (err && err.code) || 'PARSE_FAIL'); }
});
ipcMain.handle('xvd:history', function () { return ok({ history: history }); });
ipcMain.handle('xvd:history-clear', function () { history = []; saveHistory(); return ok({}); });
ipcMain.handle('xvd:history-remove', function (e, id) {
  history = history.filter(function (h) { return h.id !== id; });
  saveHistory();
  return ok({ history: history });
});
ipcMain.handle('xvd:dl-add', function (e, cfg) {
  if (!cfg || !cfg.url) return fail('下载地址为空');
  if (!/^https?:\/\//i.test(cfg.url)) return fail('下载地址不合法');
  const dir = cfg.dir || settings.downloadDir;
  const filename = safeName(cfg.filename || 'x-video.mp4');
  return ok(addDownload({
    url: cfg.url,
    dir: dir,
    filename: filename,
    threads: cfg.threads || settings.threads,
    tweetId: cfg.tweetId,
    title: cfg.title,
    thumb: cfg.thumb
  }));
});
ipcMain.handle('xvd:dl-pause', function (e, id) { const t = downloads.get(id); if (t) t.pause(); return ok({}); });
ipcMain.handle('xvd:dl-resume', function (e, id) { const t = downloads.get(id); if (t) t.resume(); return ok({}); });
ipcMain.handle('xvd:dl-cancel', function (e, id) { const t = downloads.get(id); if (t) t.cancel(); return ok({}); });
ipcMain.handle('xvd:dl-list', function () {
  const list = [];
  downloads.forEach(function (t) { list.push({ id: t.id, status: t.status, filename: t.filename, path: t.path, total: t.total, received: t.received, error: t.error, tweetId: t.tweetId, title: t.title, thumb: t.thumb }); });
  return ok({ list: list });
});

app.whenReady().then(function () {
  loadSettings();
  loadHistory();
  applyProxy();
  createWindow();
  app.on('activate', function () { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', function () { if (process.platform !== 'darwin') app.quit(); });

// 退出前中断所有任务并清掉半成品分片：队列只存在于内存，重启后无法续传，
// 留着 .xvd-tmp-* 目录只会在下载目录里堆积垃圾。
app.on('before-quit', function () {
  downloads.forEach(function (t) {
    try { t.abortAll(); cleanupDir(t.tmpDir); releasePath(t.path); } catch (e) { }
  });
});
