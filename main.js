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
let quitting = false;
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
function queueFile() { return path.join(dataDir(), 'queue.json'); }

// 设置 / 记录 / 队列都先写 .tmp 再改名：写到一半断电或强杀时，留在盘上的
// 是旧文件而不是半截 JSON，否则下次启动会「记录全空」
function writeJsonAtomic(file, value) {
  const tmp = file + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (x) { }
    return false;
  }
}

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
    settings = core.normalizeSettings(defaultSettings(), raw || {});
  } catch (e) {
    settings = defaultSettings();
  }
  if (!settings.downloadDir) settings.downloadDir = defaultSettings().downloadDir;
  return settings;
}

function saveSettings(next) {
  settings = core.normalizeSettings(Object.assign(defaultSettings(), settings || {}), next || {});
  writeJsonAtomic(settingsFile(), settings);
  applyProxy();
  // 并发数改大之后，排队里的任务要立刻起来，不能等某个在跑的任务结束才生效
  if (typeof pump === 'function') { try { pump(); } catch (e) { } }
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
  writeJsonAtomic(historyFile(), history.slice(0, 200));
}

/* ---------------- 未完成任务落盘 ---------------- */
// 队列原本只活在内存里：关掉应用（甚至只是崩溃）后，排队和正在下的任务连同
// 已下的几十 MB 分片一起消失。这里把它们写进 queue.json，启动时恢复成「已暂停」，
// 用户点「继续」就能从断点接着下。
let queueSaveTimer = null;

function serializeTask(t) {
  return {
    url: t.url,
    dir: t.dir,
    filename: t.filename,
    threads: t.threads,
    tweetId: t.tweetId,
    title: t.title,
    thumb: t.thumb,
    total: t.total,
    received: t.received,
    ranges: t.ranges,
    tmpDir: t.tmpDir,
    parts: t.parts.map(function (p) { return { index: p.index, start: p.start, size: p.size, got: p.got }; })
  };
}

let queueLastEmpty = false;

function saveQueueNow() {
  const list = [];
  downloads.forEach(function (t) {
    if (['queued', 'downloading', 'paused'].includes(t.status)) list.push(serializeTask(t));
  });
  // 没有未完成任务时，第一次要把盘上的旧记录清成空，之后就别再每次 emit 都重写一遍
  if (!list.length) {
    if (queueLastEmpty) return;
    queueLastEmpty = true;
  } else {
    queueLastEmpty = false;
  }
  writeJsonAtomic(queueFile(), { version: 1, at: Date.now(), tasks: list });
}

// 下载过程中 tick 会频繁触发，写盘要节流，否则一个小任务能写上千次
function saveQueue() {
  if (queueSaveTimer) return;
  queueSaveTimer = setTimeout(function () { queueSaveTimer = null; saveQueueNow(); }, 800);
}

// 启动时恢复：任务一律先置成「已暂停」，不自动开跑（用户的网络 / 磁盘状况可能已经变了）。
// 分片进度以磁盘上临时文件的真实大小为准——记录里的 got 可能落后于最后一次写盘。
function restoreQueue() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(queueFile(), 'utf8')); } catch (e) { raw = null; }
  const list = (raw && Array.isArray(raw.tasks)) ? raw.tasks : [];
  const restored = [];
  list.forEach(function (rec) {
    if (!rec || !rec.url || !rec.filename) return;
    const id = 't' + (++downloadSeq);
    const task = new DownloadTask({
      id: id,
      url: String(rec.url),
      dir: rec.dir || settings.downloadDir,
      filename: safeName(rec.filename || 'x-video.mp4'),
      threads: rec.threads,
      tweetId: rec.tweetId,
      title: rec.title,
      thumb: rec.thumb
    });
    task.total = Number(rec.total) || 0;
    task.ranges = rec.ranges === true ? true : (rec.ranges === false ? false : null);
    let received = 0;
    const tmpDir = String(rec.tmpDir || '');
    if (tmpDir && fs.existsSync(tmpDir)) {
      task.tmpDir = tmpDir;
      if (Array.isArray(rec.parts) && rec.parts.length) {
        task.parts = rec.parts.map(function (p) {
          const size = Math.max(0, Number(p && p.size) || 0);
          const got = Math.min(size, fileSize(path.join(tmpDir, 'part' + (Number(p && p.index) || 0) + '.tmp')));
          return { index: Number(p && p.index) || 0, start: Number(p && p.start) || 0, size: size, got: got };
        });
        received = task.parts.reduce(function (n, p) { return n + p.got; }, 0);
      } else {
        received = fileSize(path.join(tmpDir, 'single.tmp'));
      }
    }
    // 分片全下完了但上次没来得及合并：保持原样交给 start() 走合并，不必重下
    task.received = received;
    task.status = 'paused';
    task.paused = true;
    task.restored = true;
    downloads.set(id, task);
    restored.push(id);
  });
  return restored;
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
  // 队列状态变化都从这里经过，顺手把未完成任务写盘（内部节流），
  // 这样关掉应用、甚至直接强杀，下次启动都能接着下
  saveQueue();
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
    thumb: task.thumb,
    // 恢复标记要跟着推送走：续传接手后主进程清了 restored，界面若收不到这个字段，
    // 会把「上次未完成」一直挂在卡片上，下一次暂停又显示成上次遗留的任务
    restored: !!task.restored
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
    this.ranges = null;          // 探测得到的 Range 支持情况：null 未知，true / false 已知
    this.controllers = new Set();
    this.paused = false;
    this.cancelled = false;
    this.lastEmit = 0;
    this.lastBytes = 0;
    this.lastTime = Date.now();
    this.speed = 0;
    this.tmpDir = '';
    // 每次暂停 / 继续 / 取消都 +1：start() 用它判断自己是不是「已经被新一轮接管」，
    // 避免旧那轮在用户刚点「继续」时把任务判成失败并清掉已下的分片
    this.runId = 0;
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
    // 探测请求也要挂到 controllers 上：暂停 / 取消 / 退出时 abortAll 必须能立刻掐断。
    // 以前这里用的是独立的 15 秒超时信号，探测卡住时点「暂停」要等满 15 秒才生效，
    // 而且这期间任务一直占着 running 名额，并发数满了的话后面的任务全被堵住
    const ctrl = new AbortController();
    this.controllers.add(ctrl);
    const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { } }, 15000);
    try {
      const res = await net.fetch(this.url, { headers: this.headers({ range: 'bytes=0-0' }), signal: ctrl.signal });
      const cr = res.headers.get('content-range') || '';
      const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(cr);
      try { if (res.body && res.body.cancel) res.body.cancel().catch(function () { }); } catch (e) { }
      // 403 / 404 / 410 都是「这条链接没了」，不能拿错误页的 content-length 当视频体积，
      // 否则会按几百字节规划分片，最后把一段 HTML 存成 .mp4 还显示「完成」
      if (!res.ok && res.status !== 206) {
        const err = new Error('媒体地址返回 HTTP ' + res.status + (res.status === 403 || res.status === 404 || res.status === 410 ? '（链接可能已过期，请重新解析）' : ''));
        err.code = 'BAD_STATUS';
        err.retryable = res.status >= 500 || res.status === 429;
        throw err;
      }
      if (res.status === 206 && m) return { total: Number(m[1]) || 0, ranges: true };
      // 206 但没有 Content-Range：总长未知，按 0 处理。
      // 这里不能回 content-length —— 那只是这一个 1 字节分片的长度
      if (res.status === 206) return { total: 0, ranges: true };
      // 回 200 说明服务端根本没理会 Range：总长可以信 content-length，
      // 但必须标记不支持分段，否则后面每一片都会被拒
      return { total: Number(res.headers.get('content-length')) || 0, ranges: false };
    } finally {
      clearTimeout(timer);
      this.controllers.delete(ctrl);
    }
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
        // 链接过期 / 无权限这类错误重试也没用
        if (e && e.retryable === false) break;
        if (attempt < 2) await delay(400 * Math.pow(2, attempt));
      }
    }
    const err = new Error('无法获取文件大小：' + ((lastError && lastError.message) || '网络不可用'));
    err.code = 'PROBE_FAIL';
    throw err;
  }

  async fetchRange(start, end) {
    const ctrl = new AbortController();
    this.controllers.add(ctrl);
    try {
      const res = await net.fetch(this.url, {
        headers: this.headers({ range: 'bytes=' + start + '-' + end }),
        signal: ctrl.signal
      });
      // 控制器要留到响应体读完再注销（见 chunkOnce / singleOnce 的 finally），
      // 否则暂停 / 取消时 abortAll 根本碰不到这条还在推流的连接
      return { res: res, ctrl: ctrl };
    } catch (e) {
      // 请求本身失败时没人会再来注销，就地清掉，别让集合无限攒空控制器
      this.controllers.delete(ctrl);
      throw e;
    }
  }

  // 一次分片请求：从 part.got 继续拉到分片末尾。网络中断时把已收字节留在 part.got 里，
  // 由上层重试接着拉，不会因为一次抖动就丢掉整个分片甚至整个任务。
  async chunkOnce(part, tmp) {
    while (part.got < part.size) {
      if (this.paused || this.cancelled) return;
      const start = part.start + part.got;
      const end = part.start + part.size - 1;
      const before = part.got;
      const opened = await this.fetchRange(start, end);
      const res = opened.res;
      try {
        if (res.status === 416) throw new Error('服务器拒绝该分片请求（HTTP 416）');
        const contentRange = res.headers.get('content-range');
        if (!core.isRangeResponseOk(res.status, contentRange, start)) {
          const err = new Error('服务器未按分片返回（HTTP ' + res.status + '），已中断以免写出损坏文件');
          err.code = 'RANGE_UNSUPPORTED';
          throw err;
        }
        const range = core.parseContentRange(contentRange);
        if (range && range.end > end) throw new Error('服务器返回的分片范围超出请求范围，已中断以免写出损坏文件');
        const reader = res.body.getReader();
        const out = fs.createWriteStream(tmp, { flags: part.got === 0 ? 'w' : 'a' });
        let writeError = null;
        out.on('error', function (e) { writeError = e; });
        try {
          while (true) {
            const { done, value } = await readChunk(reader, opened.ctrl, 60000);
            if (done) break;
            if (this.paused || this.cancelled) break;
            const buf = Buffer.from(value);
            if (part.got + buf.length > part.size) throw new Error('服务器返回的数据超出分片范围');
            part.got += buf.length;
            this.received += buf.length;
            if (!out.write(buf)) await waitDrain(out);
            if (writeError) throw writeError;
            this.tick();
          }
        } finally {
          await closeStream(out);
        }
        if (writeError) throw writeError;
        if (this.paused || this.cancelled) return;
        // 回了 206 却一个字节都没给：再请求还是同样的结果，直接报错，别原地无限重发
        if (part.got === before) throw new Error('服务器没有返回分片数据（HTTP 206，0 字节）');
      } finally {
        this.controllers.delete(opened.ctrl);
        dropResponse(opened.ctrl, res);
      }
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
        if (!isRetryable(e)) break;
        // 写失败时 part.got 已经加过，但字节没落盘。下次续传的起点必须以临时文件
        // 的真实长度为准，否则会在文件里留下空洞，合并出来的视频是坏的。
        const actual = fileSize(tmp);
        if (actual !== part.got) {
          this.received = Math.max(0, this.received - Math.max(0, part.got - actual));
          part.got = actual;
        }
        if (attempt < 2) await delay(400 * Math.pow(2, attempt));
      }
    }
    throw lastError;
  }

  // 单连接下载（服务器不支持分段时使用）；暂停 / 断线后都从已收字节继续
  async singleOnce(tmp) {
    if (this.paused || this.cancelled) return;
    // 以磁盘上真实的字节数为准：上一轮写失败时 received 可能比文件长，
    // 照着它续传会在文件里留空洞
    this.received = fileSize(tmp);
    const opened = await this.fetchRange(this.received, '');
    const res = opened.res;
    try {
      // 续传时服务端必须按请求的起点回。回 200 说明它忽略了 Range；回了 206 却从 0 开始，
      // 这两种继续往后追加都会把整份内容重复写进文件，只能清空重下（交给 singleLoop 重置）
      const plan = core.resumePlan(res.status, res.headers.get('content-range'), this.received);
      if (plan === 'restart') {
        const err = new Error('服务器不支持断点续传');
        err.code = 'NORANGE';
        throw err;
      }
      if (!res.ok && res.status !== 206) {
        throw new Error('下载请求失败（HTTP ' + res.status + '）' + (res.status === 403 || res.status === 410 ? '（链接可能已过期，请重新解析）' : ''));
      }
      // 探测没拿到总量时（206 不带 Content-Range），这次响应自己带着总长：
      // 不补上的话「提前收流」会被当成功，把半截文件标成已完成
      if (!this.total) {
        const headerTotal = core.totalFromHeaders(res.status, res.headers.get('content-range'), res.headers.get('content-length'), this.received);
        if (headerTotal) { this.total = headerTotal; this.tick(true); }
      }
      const reader = res.body.getReader();
      const out = fs.createWriteStream(tmp, { flags: this.received === 0 ? 'w' : 'a' });
      let writeError = null;
      out.on('error', function (e) { writeError = e; });
      try {
        while (true) {
          const { done, value } = await readChunk(reader, opened.ctrl, 60000);
          if (done) break;
          if (this.paused || this.cancelled) break;
          const buf = Buffer.from(value);
          if (this.total && this.received + buf.length > this.total) {
            throw new Error('服务器返回的数据超过文件大小，已中断以免写出损坏文件');
          }
          this.received += buf.length;
          if (!out.write(buf)) await waitDrain(out);
          if (writeError) throw writeError;
          this.tick();
        }
      } finally {
        await closeStream(out);
      }
      if (writeError) throw writeError;
    } finally {
      this.controllers.delete(opened.ctrl);
      dropResponse(opened.ctrl, res);
    }
  }

  async singleLoop() {
    const tmp = path.join(this.tmpDir, 'single.tmp');
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const before = fileSize(tmp);
      try {
        await this.singleOnce(tmp);
        // 读完了，但服务端可能是「提前收流」——没报错、字节却不够。
        // 这种情况要续传补齐，不能直接判失败让用户从头再下一遍。
        if (!this.total || this.received >= this.total) return;
        lastError = new Error('下载不完整（' + this.received + '/' + this.total + ' 字节）');
      } catch (e) {
        if (this.paused || this.cancelled) return;
        lastError = e;
        // 服务器忽略 Range：清空已写内容从头再来，别把一个 100MB 的视频下到 90% 才报失败
        if (e && e.code === 'NORANGE') {
          this.received = 0;
          try { fs.truncateSync(tmp, 0); } catch (x) { }
          if (attempt < 3) continue;
          break;
        }
        if (!isRetryable(e)) break;
      }
      // 一整轮下来一个字节都没涨：再试也是白等
      if (fileSize(tmp) === before) break;
      if (attempt < 3) await delay(400 * Math.pow(2, attempt));
    }
    throw lastError;
  }

  // 合并分片：先写到同目录的临时文件，全部成功后再 rename 到最终路径。
  // 直接往最终文件里拼的话，合到一半出错（磁盘满 / 分片损坏）会在下载目录里
  // 留下一个名字正常、内容残缺的 mp4，用户根本看不出来。
  async mergeParts() {
    const merged = this.path + '.xvd-merge';
    const dest = fs.createWriteStream(merged);
    let destError = null;
    dest.on('error', function (e) { destError = e; });
    try {
      for (const part of this.parts) {
        const src = path.join(this.tmpDir, 'part' + part.index + '.tmp');
        await new Promise(function (resolve, reject) {
          const rs = fs.createReadStream(src);
          rs.on('error', reject);
          rs.on('end', resolve);
          rs.pipe(dest, { end: false });
        });
        if (destError) throw destError;
      }
      await new Promise(function (resolve, reject) {
        dest.once('error', reject);
        dest.end(function () { destError ? reject(destError) : resolve(); });
      });
      if (destError) throw destError;
      // 落盘前最后核一次总长：分片缺字节时这里能拦住，绝不把残缺文件改名成正式文件
      const mergedSize = fs.statSync(merged).size;
      if (this.total && mergedSize !== this.total) {
        throw new Error('合并后的文件大小为 ' + mergedSize + ' 字节，与预期的 ' + this.total + ' 字节不符');
      }
    } catch (e) {
      try { dest.destroy(); } catch (x) { }
      try { fs.unlinkSync(merged); } catch (x) { }
      throw e;
    }
    await fsp.rename(merged, this.path);
  }

  async start() {
    // 记下本轮编号：中途被暂停 / 继续 / 取消打断后，这一轮就该安静退出，
    // 不能再去判「下载不完整」或者接管最终状态（新一轮会接手）
    const run = this.runId;
    const stale = () => run !== this.runId;
    this.status = 'downloading';
    this.error = '';
    try {
      // 首次启动才做探测与分片规划；暂停后续跑直接复用已下载的分片进度
      fs.mkdirSync(this.dir, { recursive: true });
      // 恢复的任务已经有分片目录（可能在上次用的下载目录里），不能按新 id 重开一个，
      // 否则断点进度就白存了
      if (!this.path) this.path = uniquePath(this.dir, this.filename);
      if (!this.tmpDir) this.tmpDir = path.join(this.dir, '.xvd-tmp-' + this.id);
      fs.mkdirSync(this.tmpDir, { recursive: true });
      // 探测阶段就被暂停的任务：续跑时 total 还是 0，若不再探一次就会静默降级成单连接，
      // 白丢多线程加速。只在「一个字节都还没下、也没规划分片」时补探。
      if (!this.total && !this.received && !this.parts.length) {
        const info = await this.probe();
        this.total = info.total;
        this.ranges = info.ranges;
        if (stale()) return;
      }
      // 还没下任何字节时规划分片。正常情况下紧跟探测；探测阶段就被暂停的任务，
      // 续跑时也能走到这里补上规划，不会白降级成单连接
      if (!this.parts.length && !this.received) {
        const chunked = core.decideChunked(this.total, this.threads, this.ranges);
        checkDiskSpace(this.dir, this.total, chunked);
        if (chunked) {
          const n = Math.min(this.threads, Math.max(2, Math.ceil(this.total / (3 * 1024 * 1024))));
          const chunk = Math.floor(this.total / n);
          for (let i = 0; i < n; i += 1) {
            const start = i * chunk;
            const end = i === n - 1 ? this.total - 1 : (i + 1) * chunk - 1;
            this.parts.push({ index: i, start: start, size: end - start + 1, got: 0 });
          }
        }
      }
      if (this.parts.length) {
        // 用 allSettled 等所有分片都收尾再判定失败：Promise.all 会在第一个分片报错时
        // 立刻返回，其余分片仍在往临时目录里写，而这里随后就会清目录、把任务报失败，
        // 结果是「任务已经失败、后台还在写盘」，Windows 上还会删不掉目录
        const results = await Promise.allSettled(this.parts.map((p) => this.partLoop(p, 0)));
        const failure = results.filter(function (r) { return r.status === 'rejected'; })[0];
        if (failure) {
          const e = failure.reason;
          // 服务端「口头支持」分段、实际把 Range 丢掉：一个字节都没下成时改走单连接，
          // 总比让用户对着一个能下的链接反复失败好
          if (e && e.code === 'RANGE_UNSUPPORTED' && !this.received && !this.paused && !this.cancelled && !stale()) {
            this.ranges = false;
            this.parts = [];
            cleanupDir(this.tmpDir);
            fs.mkdirSync(this.tmpDir, { recursive: true });
            this.tick(true);
          } else throw e;
        }
      }
      if (!this.parts.length) await this.singleLoop();
      if (stale()) return;
      if (this.paused) { this.status = 'paused'; this.tick(true); return; }
      if (this.cancelled) { this.status = 'cancelled'; this.tick(true); cleanupDir(this.tmpDir); releasePath(this.path); return; }
      if (this.parts.length) {
        // 分片模式的完整性交给 mergeParts 按临时文件实际大小核对
        if (!this.total) this.total = this.received;
        await this.mergeParts();
      } else {
        // 单连接落盘前也按磁盘真实大小核对：received 只是内存计数，
        // 恢复出来的临时文件可能比预期长（上次写到一半的旧数据），直接改名会交出坏文件
        const tmpFile = path.join(this.tmpDir, 'single.tmp');
        const got = fileSize(tmpFile);
        if (!this.total) this.total = got;
        if (got !== this.total) throw new Error('下载文件大小与预期不符（' + got + '/' + this.total + ' 字节）');
        this.received = got;
        await fsp.rename(tmpFile, this.path);
      }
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
        dir: path.dirname(this.path),
        size: size,
        thumb: this.thumb,
        at: Date.now(),
        url: this.url
      });
    } catch (e) {
      if (this.cancelled) {
        this.status = 'cancelled';
        this.error = '';
        // 中断前已收的字节到这里都收尾完成，就地清理，避免留下 .xvd-tmp-* 残骸
        cleanupDir(this.tmpDir);
        releasePath(this.path);
      }
      // 退出应用时主动 abort 掉连接：这不是失败，要按暂停收尾，
      // 更不能清理分片目录——否则「关掉应用再打开」就永远接不上断点
      else if (this.paused || quitting) { this.status = 'paused'; }
      // 用户刚点了「继续」：这轮是被打断的旧任务，新一轮会接着下，
      // 这里既不能报错，也不能清理分片，否则进度白丢
      else if (stale()) { return; }
      else { this.status = 'error'; this.error = friendlyError(e); }
      this.speed = 0;
      // 先清临时目录再上报失败：界面显示「失败」时目录里不应再留半截 .xvd-tmp-*
      if (this.status === 'error') { cleanupDir(this.tmpDir); releasePath(this.path); }
      this.tick(true);
    }
  }

  pause() {
    if (!['queued', 'downloading'].includes(this.status)) return;
    this.runId += 1;
    this.paused = true;
    this.status = 'paused';
    this.abortAll();
    this.tick(true);
  }

  resume() {
    if (this.status !== 'paused') return;
    this.runId += 1;
    this.paused = false;
    // 已经接手断点了，卡片上不该再挂着「上次未完成」
    this.restored = false;
    this.status = 'queued';
    this.tick(true);
    // 上一轮可能还没完全退场（还在关写流），这时候再 pump 会两轮并发抢同一批分片；
    // 交给上一轮的 finally 重新 pump 就够了
    if (!running.has(this.id)) pump();
  }

  cancel() {
    if (['done', 'error', 'cancelled'].includes(this.status)) return;
    this.runId += 1;
    this.cancelled = true;
    this.abortAll();
    this.status = 'cancelled';
    this.speed = 0;
    // 取消后立刻清一次：状态一变成「已取消」，目录里就不该再有半截分片。
    // 写流还没关时 Windows 会 EBUSY 删不掉，这种情况交给 start() 收尾再删一遍。
    cleanupDir(this.tmpDir);
    if (!running.has(this.id)) releasePath(this.path);
    this.tick(true);
  }

  abortAll() {
    this.controllers.forEach(function (c) { try { c.abort(); } catch (e) { } });
    this.controllers.clear();
  }
}

function dropResponse(ctrl, res) {
  // 不能 await body.cancel()：服务端还在推大体积响应时它会一直挂着，
  // 任务就永远停在「下载中」。直接 abort 掉这次请求最干净。
  if (ctrl) { try { ctrl.abort(); } catch (e) { } return; }
  if (res && res.body && res.body.cancel) { try { res.body.cancel().catch(function () { }); } catch (e) { } }
}

// 写流缓冲满了要等 'drain'。但如果同时写失败（磁盘满 / 权限），'drain' 永远不会来，
// 光等它会把任务永久卡在「下载中」——所以错误和关闭也要一起监听。
function waitDrain(stream) {
  return new Promise(function (resolve, reject) {
    let settled = false;
    const cleanup = function () {
      stream.removeListener('drain', onDrain);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };
    const onDrain = function () { if (settled) return; settled = true; cleanup(); resolve(); };
    const onError = function (e) { if (settled) return; settled = true; cleanup(); reject(e); };
    const onClose = function () { if (settled) return; settled = true; cleanup(); reject(new Error('写入流已关闭')); };
    stream.on('drain', onDrain);
    stream.on('error', onError);
    stream.on('close', onClose);
  });
}

// 关写流并等它真正收尾：出错时 'finish' 不会触发（end 的回调也就永不回来），
// 必须把 'error' / 'close' 也算作结束，否则失败会变成卡死。
function closeStream(stream) {
  return new Promise(function (resolve) {
    let settled = false;
    const finish = function () { if (settled) return; settled = true; resolve(); };
    stream.once('finish', finish);
    stream.once('close', finish);
    stream.once('error', finish);
    try { stream.end(); } catch (e) { finish(); }
  });
}

// 读响应体的看门狗：连接活着但再也不发数据时（常见于被中间设备掐断），
// reader.read() 会永久 pending，这里超时后 abort 掉请求并按错误重试。
function readChunk(reader, ctrl, ms) {
  return new Promise(function (resolve, reject) {
    let settled = false;
    const timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      try { ctrl.abort(); } catch (e) { }
      reject(new Error('读取超时（' + Math.round(ms / 1000) + ' 秒没有收到数据）'));
    }, ms);
    reader.read().then(function (r) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    }, function (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

function cleanupDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
}

// 崩溃 / 强杀之后，下载目录里会留下 .xvd-tmp-* 和 .xvd-merge 半成品：
// 队列只存在内存里，重启后没法续传，这些就是纯垃圾。启动时清掉超过 24 小时的，
// 既不攒垃圾，也不会误删另一个实例正在下的任务。
function sweepStaleTemp(dir, keep) {
  if (!dir) return;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return; }
  const cutoff = Date.now() - 24 * 3600 * 1000;
  names.forEach(function (name) {
    if (!/^\.xvd-tmp-/.test(name) && !/\.xvd-merge$/.test(name)) return;
    const p = path.join(dir, name);
    // 仍在恢复出来的队列里、等着用户点继续的断点，不能当垃圾清掉
    if (keep && keep.has(p)) return;
    try {
      if (fs.statSync(p).mtimeMs > cutoff) return;
      fs.rmSync(p, { recursive: true, force: true });
    } catch (e) { }
  });
}

function fileSize(p) {
  try { return fs.statSync(p).size; } catch (e) { return 0; }
}

// 服务器明确拒绝（4xx）或不遵守 Range 时重试没有意义，只会白等几轮退避
function isRetryable(e) {
  const msg = String((e && e.message) || '');
  if (/HTTP 4\d\d/.test(msg)) return false;
  if (/不支持断点续传|超出分片范围|未按分片返回|没有返回分片数据/.test(msg)) return false;
  return true;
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
  // Windows 上目录层级深 + 标题长很容易越过 260 字符上限，报错原文是 ENAMETOOLONG / ENOENT，
  // 用户完全看不出该怎么办
  if ((e && (e.code === 'ENAMETOOLONG' || e.code === 'ENOENT')) || /ENAMETOOLONG|name too long|path too long/i.test(msg)) {
    return '保存路径过长：请把下载目录换成层级更浅的位置（例如 D:\\下载），或缩短文件名后重试';
  }
  // Chromium 的网络错误原样抛给用户（net::ERR_...）没人看得懂，统一换成能照着操作的提示
  if (/ERR_(NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED|CONNECTION_(RESET|REFUSED|CLOSED|TIMED_OUT|ABORTED)|TUNNEL_CONNECTION_FAILED|BLOCKED_BY_CLIENT|EMPTY_RESPONSE)/.test(msg)) {
    return '网络连接失败：请检查网络，或在「设置 → 网络代理」里换一个可用代理后重试';
  }
  return msg;
}

function pump() {
  // 正在退出：不要再拉起排队任务，否则退出途中又新建临时目录
  if (quitting) return;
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

// 同一个媒体已经在排队 / 下载 / 暂停时不再建新任务：连点两下「下载」会让同一个
// 文件被下两遍，白占带宽还多出个「(1)」文件。
// 判定要连目录与文件名一起比——不同推文可能引用同一个媒体地址，但期望的文件名不同，
// 那种情况是两个正常任务，不能互相顶掉
function findActiveTask(url, dir, filename) {
  let hit = null;
  downloads.forEach(function (t) {
    if (hit) return;
    if (t.url !== url) return;
    if (t.dir !== dir || t.filename !== filename) return;
    if (['queued', 'downloading', 'paused'].includes(t.status)) hit = t;
  });
  return hit;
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
  // 内存里也截断：只写盘截断的话，长时间运行后内存会一直涨
  if (history.length > 200) history.length = 200;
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
  // 点击「打开原推」/ 缩略图 / 正文里的任何外链，默认行为是在应用内新建一个裸 BrowserWindow，
  // 既绕开代理设置也没法用应用自己的界面管；统一交给系统浏览器，并挡住整窗跳走
  win.webContents.setWindowOpenHandler(function (details) {
    if (/^https?:\/\//i.test(details.url)) shell.openExternal(details.url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', function (e, url) {
    if (url === win.webContents.getURL()) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  win.loadFile(path.join(__dirname, 'index.html'));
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
ipcMain.handle('xvd:history', function () {
  // 带上文件是否还在：用户手动删掉 / 清理下载目录后，记录页不应再假装能打开
  const list = history.map(function (h) {
    let missing = true;
    try { missing = !h.path || !fs.existsSync(h.path); } catch (e) { missing = true; }
    return Object.assign({}, h, { missing: missing });
  });
  return ok({ history: list });
});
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
  // 只有「单个下载按钮」这种明确的一次性操作才去重：批量下载里两条推文可能引用
  // 同一个媒体地址、期望生成两份文件，不能被当成重复顶掉
  if (cfg.dedupe) {
    const active = findActiveTask(String(cfg.url), dir, filename);
    if (active) return ok({ id: active.id, duplicate: true });
  }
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
// 队列里的已完成 / 失败 / 已取消任务只在界面上一键清掉是不够的：主进程的 downloads
// 表会一直攒着标题、缩略图、路径，长会话越用越大。这里同步回收。
ipcMain.handle('xvd:dl-clear-done', function () {
  const removed = [];
  downloads.forEach(function (t, id) {
    if (['done', 'error', 'cancelled'].includes(t.status) && !running.has(id)) {
      removed.push(id);
      downloads.delete(id);
    }
  });
  saveQueueNow();
  return ok({ removed: removed });
});
// 队列卡片上的「移除」必须真的把任务从主进程表里删掉：只在渲染层 delete 一次，
// 下一次其它任务 tick 推全量列表时卡片又会长回来，看着像点了没反应
ipcMain.handle('xvd:dl-remove', function (e, id) {
  const t = downloads.get(id);
  if (!t) return ok({ removed: false });
  if (['queued', 'downloading', 'paused'].includes(t.status) || running.has(id)) {
    return { ok: false, error: '任务还在进行，请先取消' };
  }
  releasePath(t.path);
  downloads.delete(id);
  saveQueueNow();
  return ok({ removed: true });
});
ipcMain.handle('xvd:dl-list', function () {
  const list = [];
  downloads.forEach(function (t) { list.push({ id: t.id, status: t.status, filename: t.filename, path: t.path, total: t.total, received: t.received, error: t.error, tweetId: t.tweetId, title: t.title, thumb: t.thumb, restored: !!t.restored }); });
  return ok({ list: list });
});

// 只允许开一个实例：双开会让两个进程同时写 settings.json / history.json，
// 后写的把先写的记录整份覆盖掉，同一个文件也可能被两个任务同时抢
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', function () {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(function () {
    loadSettings();
    loadHistory();
    // 先恢复队列拿到断点目录，再清扫垃圾，避免把等下要续传的分片当残留删掉
    const restored = restoreQueue();
    const keep = new Set();
    downloads.forEach(function (t) { if (t.tmpDir) keep.add(t.tmpDir); });
    sweepStaleTemp(settings.downloadDir, keep);
    applyProxy();
    createWindow();
    if (restored.length) console.log('[xvd] 已恢复 ' + restored.length + ' 个未完成任务，等待用户继续');
    app.on('activate', function () { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}

app.on('window-all-closed', function () { if (process.platform !== 'darwin') app.quit(); });

// 退出前中断所有任务并清掉半成品分片：队列只存在于内存，重启后无法续传，
// 留着 .xvd-tmp-* 目录只会在下载目录里堆积垃圾。
app.on('before-quit', function () {
  quitting = true;
  // 只掐断连接，不删临时分片：未完成的任务已经在 queue.json 里，
  // 下次启动能从这个断点接着下
  downloads.forEach(function (t) {
    try { t.abortAll(); } catch (e) { }
  });
  if (queueSaveTimer) { clearTimeout(queueSaveTimer); queueSaveTimer = null; }
  saveQueueNow();
});
