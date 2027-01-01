'use strict';

/* ============================================================
 * X 视频下载器 · 端到端冒烟
 * 本地 mock 同时充当「解析 API」与「视频 CDN」：
 *  - 验证解析 → 渲染 → 分片下载 → 落盘（字节级校验）
 *  - 验证暂停/取消、批量下载、队列与设置页
 * 不依赖真实 X 网络，因此可在 CI / 无代理环境运行。
 * ============================================================ */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { _electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xvd-smoke-'));
const DL = path.join(TMP, 'downloads');
const DATA = path.join(TMP, 'userdata');
const ART = path.join(ROOT, 'artifacts');
fs.mkdirSync(DL, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(ART, { recursive: true });

const HIGH = Buffer.alloc(8 * 1000 * 1000, 0x41); // 8MB：触发分片多线程
const SLOW = Buffer.alloc(2 * 1000 * 1000, 0x42); // 2MB：服务端限速，便于测试取消
const PHOTO = Buffer.alloc(180 * 1000, 0x43);
const SMALL = Buffer.alloc(3 * 1000 * 1000, 0x44); // 3MB：<6MB 走单连接，用于测「单连接断线续传」
const NORANGE = Buffer.alloc(2 * 1000 * 1000, 0x45); // 2MB：忽略 Range + 中途断线，必须清空重下
const PAUSE = Buffer.alloc(8 * 1000 * 1000, 0x46); // 8MB：限速，用于测暂停 / 继续
const NOLEN = Buffer.alloc(2 * 1000 * 1000, 0x47); // 2MB：探测拿不到总长 + 首次提前收流
const OFFSET_LIE = Buffer.alloc(2 * 1000 * 1000, 0x48); // 2MB：续传时无视请求起点，永远从 0 回
const HIGH_MD5 = crypto.createHash('md5').update(HIGH).digest('hex');
const PHOTO_MD5 = crypto.createHash('md5').update(PHOTO).digest('hex');
const SMALL_MD5 = crypto.createHash('md5').update(SMALL).digest('hex');
const NORANGE_MD5 = crypto.createHash('md5').update(NORANGE).digest('hex');
const PAUSE_MD5 = crypto.createHash('md5').update(PAUSE).digest('hex');
const NOLEN_MD5 = crypto.createHash('md5').update(NOLEN).digest('hex');
const OFFSET_LIE_MD5 = crypto.createHash('md5').update(OFFSET_LIE).digest('hex');

const TWEET_ID = '1234567890123456789';
const TWEET_ID_2 = '2234567890123456789';
const TWEET_ID_BAD = '3234567890123456789'; // 专用：其媒体 CDN 忽略 Range
const TWEET_ID_LIAR = '5234567890123456789'; // 专用：探测假装支持 Range，分片请求却回 200
const TWEET_ID_EDGE = '4234567890123456789'; // 专用：单连接续传 / 忽略 Range / 暂停继续
const TWEET_ID_EDGE2 = '7234567890123456789'; // 专用：未知总长提前收流 / 续传起点被无视

function tweetJson(id, base) {
  const data = {
    code: 200,
    message: 'OK',
    tweet: {
      url: 'https://x.com/mock/status/' + id,
      id: id,
      text: 'Mock 推文 ' + id.slice(-4) + '：这是一条用于端到端测试的视频推文，包含两种画质和一个图片。',
      author: { name: 'Mock Author', screen_name: 'mock_author', avatar_url: base + '/avatar.jpg' },
      created_at: 'Wed Nov 25 10:00:00 +0000 2026',
      likes: 1200, retweets: 300, replies: 88, views: 45000,
      media: {
        videos: [
          {
            type: 'video',
            thumbnail_url: base + '/thumb1.jpg',
            duration: 30,
            variants: [
              { url: base + '/media/high.mp4', bitrate: 2176000, content_type: 'video/mp4', width: 1280, height: 720 },
              { url: base + '/media/high-480.mp4', bitrate: 832000, content_type: 'video/mp4', width: 854, height: 480 },
              { url: base + '/media/hls.m3u8', content_type: 'application/x-mpegURL' }
            ]
          },
          {
            type: 'video',
            thumbnail_url: base + '/thumb2.jpg',
            duration: 12,
            variants: [{ url: base + '/media/slow.mp4', bitrate: 1200000, content_type: 'video/mp4', width: 720, height: 1280 }]
          }
        ],
        photos: [{ url: base + '/media/photo.jpg', width: 1200, height: 800 }]
      }
    }
  };
  if (id === TWEET_ID_BAD || id === TWEET_ID_LIAR) {
    data.tweet.media = {
      videos: [{
        type: 'video',
        thumbnail_url: base + '/thumb1.jpg',
        duration: 5,
        variants: [{ url: base + (id === TWEET_ID_BAD ? '/media/range-broken.mp4' : '/media/range-liar.mp4'), bitrate: 1000000, content_type: 'video/mp4', width: 640, height: 360 }]
      }],
      photos: []
    };
  }
  if (id === TWEET_ID_EDGE2) {
    data.tweet.media = {
      videos: [
        {
          type: 'video', thumbnail_url: base + '/thumb1.jpg', duration: 6,
          variants: [{ url: base + '/media/nolen.mp4', bitrate: 900000, content_type: 'video/mp4', width: 640, height: 360 }]
        },
        {
          type: 'video', thumbnail_url: base + '/thumb2.jpg', duration: 6,
          variants: [{ url: base + '/media/offset-lie.mp4', bitrate: 900000, content_type: 'video/mp4', width: 640, height: 360 }]
        }
      ],
      photos: []
    };
  }
  if (id === TWEET_ID_EDGE) {
    data.tweet.media = {
      videos: [
        {
          type: 'video', thumbnail_url: base + '/thumb1.jpg', duration: 6,
          variants: [{ url: base + '/media/small-drop.mp4', bitrate: 900000, content_type: 'video/mp4', width: 640, height: 360 }]
        },
        {
          type: 'video', thumbnail_url: base + '/thumb2.jpg', duration: 4,
          variants: [{ url: base + '/media/norange.mp4', bitrate: 800000, content_type: 'video/mp4', width: 640, height: 360 }]
        },
        {
          type: 'video', thumbnail_url: base + '/thumb1.jpg', duration: 8,
          variants: [{ url: base + '/media/pause.mp4', bitrate: 1000000, content_type: 'video/mp4', width: 640, height: 360 }]
        }
      ],
      photos: []
    };
  }
  return data;
}

function sendRange(req, res, buf, filePath) {
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length, 'accept-ranges': 'bytes' });
    res.end(buf);
    return;
  }
  const m = /bytes=(\d+)-(\d*)/.exec(range);
  const start = Number(m[1]) || 0;
  const end = m[2] ? Number(m[2]) : buf.length - 1;
  res.writeHead(206, {
    'content-type': 'application/octet-stream',
    'content-range': 'bytes ' + start + '-' + end + '/' + buf.length,
    'content-length': String(end - start + 1),
    'accept-ranges': 'bytes'
  });
  res.end(buf.subarray(start, end + 1));
}

let dropOnce = true;
let dropCount = 0;
let liarChunks = 0;
let dropSmallOnce = true;
let dropNoRangeOnce = true;
let nolenEarly = true;
let offsetDrop = true;
const server = http.createServer(function (req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const base = 'http://127.0.0.1:' + server.address().port;
  if (url.pathname.startsWith('/status/')) {
    const id = url.pathname.split('/').pop();
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(tweetJson(/^\d+$/.test(id) ? id : TWEET_ID, base)));
    return;
  }
  // 故意在第一个分片的中途掐断一次连接，验证主进程会自动从已收字节重试：
  // 只用 bytes=0-0 的探测请求不受影响，重试后最终字节必须仍与源文件一致。
  if (url.pathname === '/media/high.mp4') {
    const range = String(req.headers.range || '');
    if (dropOnce && /^bytes=0-\d+$/.test(range) && !/^bytes=0-0$/.test(range)) {
      dropOnce = false;
      dropCount += 1;
      console.log('[smoke] 已模拟一次断线，等待客户端自动重试…');
      const total = HIGH.length;
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': 'bytes 0-' + (total - 1) + '/' + total,
        'content-length': String(total),
        'accept-ranges': 'bytes'
      });
      res.write(HIGH.subarray(0, 120000), function () { setTimeout(function () { res.destroy(); }, 10); });
      return;
    }
    return sendRange(req, res, HIGH);
  }
  if (url.pathname === '/media/high-480.mp4') return sendRange(req, res, HIGH.subarray(0, 1000));
  // 单连接（<6MB）场景：首次拉流中途断线，客户端应从已收字节续传而不是从头重来
  if (url.pathname === '/media/small-drop.mp4') {
    const range = String(req.headers.range || '');
    if (dropSmallOnce && /^bytes=0-\d+$/.test(range) && !/^bytes=0-0$/.test(range)) {
      dropSmallOnce = false;
      const total = SMALL.length;
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': 'bytes 0-' + (total - 1) + '/' + total,
        'content-length': String(total),
        'accept-ranges': 'bytes'
      });
      res.write(SMALL.subarray(0, 900000), function () { setTimeout(function () { res.destroy(); }, 10); });
      return;
    }
    return sendRange(req, res, SMALL);
  }
  // 忽略 Range 的 CDN（只回 200 全量）+ 中途断线：
  // 客户端必须先清空已写内容再从头下，绝不能把整份文件再追加一遍
  if (url.pathname === '/media/norange.mp4') {
    const range = String(req.headers.range || '');
    if (dropNoRangeOnce && !/^bytes=0-0$/.test(range)) {
      dropNoRangeOnce = false;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(NORANGE.length) });
      res.write(NORANGE.subarray(0, 600000), function () { setTimeout(function () { res.destroy(); }, 10); });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(NORANGE.length), 'accept-ranges': 'bytes' });
    res.end(NORANGE);
    return;
  }
  // 限速 1 MB/s，留出点「暂停」的时间
  if (url.pathname === '/media/pause.mp4') {
    const range = req.headers.range;
    const m = range ? /bytes=(\d+)-(\d*)/.exec(range) : null;
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Number(m[2]) : PAUSE.length - 1;
    res.writeHead(m ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'content-length': String(end - start + 1),
      ...(m ? { 'content-range': 'bytes ' + start + '-' + end + '/' + PAUSE.length } : {})
    });
    let pos = start;
    const timer = setInterval(function () {
      if (pos > end) { clearInterval(timer); res.end(); return; }
      const chunk = PAUSE.subarray(pos, Math.min(end + 1, pos + 32768));
      pos += chunk.length;
      res.write(chunk);
    }, 30);
    req.on('close', function () { clearInterval(timer); });
    return;
  }
  if (url.pathname === '/media/range-liar.mp4') {
    // 探测请求（bytes=0-0）假装支持分段，真正的分片请求全部回 200：
    // 客户端必须识别出来并降级成单连接，而不是每个分片都失败
    if (/^bytes=0-0$/.test(String(req.headers.range || ''))) {
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-0/' + HIGH.length, 'content-length': '1', 'accept-ranges': 'bytes' });
      res.end(HIGH.subarray(0, 1));
      return;
    }
    liarChunks += 1;
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(HIGH.length), 'accept-ranges': 'bytes' });
    res.end(HIGH);
    return;
  }
  if (url.pathname === '/media/range-broken.mp4') {
    // 模拟忽略 Range 的 CDN：任何请求都回 200 + 整个文件。
    // 客户端必须拒绝，否则会把整份内容追加进单个分片，合出体积翻倍的坏文件。
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(HIGH.length), 'accept-ranges': 'bytes' });
    res.end(HIGH);
    return;
  }
  // 探测特别慢的端点：bytes=0-0 的探测请求延迟 8 秒才回响应头，
  // 用来验证探测阶段点「暂停」能立刻掐断请求、马上让出并发名额
  if (url.pathname === '/media/slowprobe.mp4') {
    if (/^bytes=0-0$/.test(String(req.headers.range || ''))) {
      const timer = setTimeout(function () { try { sendRange(req, res, SMALL); } catch (e) { } }, 8000);
      req.on('close', function () { clearTimeout(timer); });
      return;
    }
    return sendRange(req, res, SMALL);
  }
  if (url.pathname === '/media/photo.jpg') return sendRange(req, res, PHOTO);
  if (url.pathname === '/media/slow.mp4') {
    // 限速：每 40ms 发 32KB，保证「取消」来得及
    const range = req.headers.range;
    const m = range ? /bytes=(\d+)-(\d*)/.exec(range) : null;
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Number(m[2]) : SLOW.length - 1;
    res.writeHead(m ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'content-length': String(end - start + 1),
      ...(m ? { 'content-range': 'bytes ' + start + '-' + end + '/' + SLOW.length } : {})
    });
    let pos = start;
    const timer = setInterval(function () {
      if (pos > end) { clearInterval(timer); res.end(); return; }
      const chunk = SLOW.subarray(pos, Math.min(end + 1, pos + 32768));
      pos += chunk.length;
      res.write(chunk);
    }, 40);
    req.on('close', function () { clearInterval(timer); });
    return;
  }
  // 探测拿不到总长（206 却不带 Content-Range），首次拉流又「声明了整段长度、
  // 只发一部分就断」：客户端必须用这次响应的长度补出总量，续传补齐剩下的字节，
  // 而不是把 700KB 的半截文件当完成
  if (url.pathname === '/media/nolen.mp4') {
    const range = String(req.headers.range || '');
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    const start = m ? Number(m[1]) : 0;
    if (/^bytes=0-0$/.test(range)) {
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': '1', 'accept-ranges': 'bytes' });
      res.end(NOLEN.subarray(0, 1));
      return;
    }
    res.writeHead(206, {
      'content-type': 'application/octet-stream',
      'content-length': String(NOLEN.length - start),
      'content-range': 'bytes ' + start + '-' + (NOLEN.length - 1) + '/' + NOLEN.length,
      'accept-ranges': 'bytes'
    });
    if (nolenEarly) {
      nolenEarly = false;
      res.write(NOLEN.subarray(start, start + 700000), function () { res.end(); });
      return;
    }
    res.end(NOLEN.subarray(start));
    return;
  }
  // 续传时无视请求起点，永远从 0 开始回 206：客户端必须校验 Content-Range 起点，
  // 否则会把整份内容追加到文件中间，合出一个又大又坏的「完成」文件
  if (url.pathname === '/media/offset-lie.mp4') {
    const range = String(req.headers.range || '');
    const m = /bytes=(\d+)-/.exec(range);
    const start = m ? Number(m[1]) : 0;
    if (/^bytes=0-0$/.test(range)) {
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-0/' + OFFSET_LIE.length, 'content-length': '1', 'accept-ranges': 'bytes' });
      res.end(OFFSET_LIE.subarray(0, 1));
      return;
    }
    if (offsetDrop) {
      offsetDrop = false;
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': 'bytes 0-' + (OFFSET_LIE.length - 1) + '/' + OFFSET_LIE.length,
        'content-length': String(OFFSET_LIE.length),
        'accept-ranges': 'bytes'
      });
      res.write(OFFSET_LIE.subarray(0, 600000), function () { setTimeout(function () { res.destroy(); }, 10); });
      return;
    }
    // 无论请求从哪儿开始，一律回 0 起的整份内容
    res.writeHead(206, {
      'content-type': 'application/octet-stream',
      'content-range': 'bytes 0-' + (OFFSET_LIE.length - 1) + '/' + OFFSET_LIE.length,
      'content-length': String(OFFSET_LIE.length),
      'accept-ranges': 'bytes'
    });
    res.end(OFFSET_LIE);
    return;
  }
  if (url.pathname === '/avatar.jpg' || url.pathname === '/thumb1.jpg' || url.pathname === '/thumb2.jpg') {
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': 1 });
    res.end(Buffer.from([0xff]));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

function md5File(p) {
  return crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex');
}

(async function main() {
  await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
  const PORT = server.address().port;
  const base = 'http://127.0.0.1:' + PORT;
  // 同一个 userData / 下载目录再启动一次，用来验证「关掉应用不丢任务」
  const launch = async function () {
    const a = await _electron.launch({
      executablePath: require('electron'),
      args: ['.', '--no-sandbox'],
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        XVD_API_FX: base,
        XVD_API_VX: base,
        XVD_API_SYND: base,
        XVD_USER_DATA: DATA,
        XVD_DOWNLOAD_DIR: DL
      })
    });
    const p = await a.firstWindow();
    await p.waitForTimeout(900);
    return { app: a, page: p };
  };
  const boot1 = await launch();
  const app = boot1.app;
  const page = boot1.page;

  const shotOf = async function (target, name) {
    const b64 = await target.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
    fs.writeFileSync(path.join(ART, name + '.png'), Buffer.from(b64, 'base64'));
  };
  const shot = function (name) { return shotOf(app, name); };

  const waitDone = async function (count) {
    try {
      await page.waitForFunction((n) => {
        const cards = [...document.querySelectorAll('#queue-list .queue-card')];
        const done = cards.filter((c) => /完成/.test(c.querySelector('.queue-status').textContent)).length;
        return done >= n;
      }, count, { timeout: 60000 });
    } catch (e) {
      // 卡住时把每个任务的状态打出来，否则只看到一句 timeout，根本不知道卡在哪
      const statuses = await page.evaluate(() => [...document.querySelectorAll('#queue-list .queue-card')]
        .map((c) => (c.querySelector('.queue-name') || {}).textContent + ' → ' + (c.querySelector('.queue-status') || {}).textContent));
      console.error('[smoke] 等待 ' + count + ' 个任务完成超时，当前队列：\n  ' + statuses.join('\n  '));
      throw e;
    }
  };

  // 1) 单条解析与渲染
  await page.fill('#link-input', 'https://x.com/mock/status/' + TWEET_ID);
  await page.click('#parse-btn');
  await page.locator('#result').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal((await page.locator('#author-name').textContent()).trim(), 'Mock Author', '作者名应渲染');
  assert.match(await page.locator('#tweet-open').getAttribute('href'), /status\/1234567890123456789/, '应能打开原推');
  const rows = await page.locator('.media-row').count();
  assert.equal(rows, 3, '应渲染 2 个视频 + 1 张图片');
  const opts = await page.locator('.media-row').first().locator('.quality-select option').allTextContents();
  assert.equal(opts.length, 2, 'm3u8 应被剔除，只剩 2 个 mp4 画质');
  assert.match(opts[0], /720p/, '默认最高画质应为 720p');
  assert.match(await page.locator('.media-row').first().locator('.media-size').textContent(), /预估 7\.8 MB/, '应显示预估体积');
  await shot('01-home-result');

  // 1b) 缩略图 / 原推链接：应交给系统浏览器，不能在应用内新建一个裸窗口
  await app.evaluate(({ shell }) => {
    globalThis.__opened = [];
    shell.openExternal = (u) => { globalThis.__opened.push(u); return Promise.resolve(); };
  });
  await page.locator('.media-row').first().locator('.media-thumb').click();
  await page.waitForTimeout(800);
  const openedUrls = await app.evaluate(() => globalThis.__opened || []);
  assert.ok(openedUrls.length === 1 && /^https?:\/\//.test(openedUrls[0]), '外链应交系统浏览器 · 实际: ' + JSON.stringify(openedUrls));
  assert.equal(app.windows().length, 1, '不应在应用内新建窗口 · 实际窗口数: ' + app.windows().length);

  // 2) 分片下载 → 落盘字节校验
  await page.locator('.media-row').first().locator('.dl-one').click();
  await page.locator('#queue-panel').waitFor({ state: 'visible', timeout: 5000 });
  await waitDone(1);
  const files = fs.readdirSync(DL).filter((n) => n.endsWith('.mp4'));
  assert.equal(files.length, 1, '应落盘 1 个 mp4');
  const p1 = path.join(DL, files[0]);
  assert.equal(md5File(p1), HIGH_MD5, '分片下载合并后字节应与源一致');
  assert.equal(fs.statSync(p1).size, HIGH.length, '文件大小应与源一致');
  assert.ok(!fs.readdirSync(DL).some((n) => n.startsWith('.xvd-tmp-')), '临时分片目录应被清理');
  await shot('02-queue-done');
  await page.click('#queue-close');

  // 3) 取消限速下载
  await page.locator('.media-row').nth(1).locator('.dl-one').click();
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('#queue-list .queue-card')];
    return cards.some((c) => /下载中/.test(c.querySelector('.queue-status').textContent));
  }, null, { timeout: 15000 });
  const cancelBtn = page.locator('#queue-list .queue-card').first().locator('.queue-btns .btn.danger');
  await cancelBtn.click();
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('#queue-list .queue-card')];
    return cards.some((c) => /已取消/.test(c.querySelector('.queue-status').textContent));
  }, null, { timeout: 15000 });
  assert.ok(!fs.readdirSync(DL).some((n) => n.includes('slow')), '取消后不应留下半成品文件');
  assert.ok(!fs.readdirSync(DL).some((n) => n.startsWith('.xvd-tmp-')), '取消后临时分片目录也应清理');
  await page.click('#queue-close');

  // 4) 图片下载
  await page.locator('.media-row').nth(2).locator('.dl-photo').click();
  await waitDone(2);
  const jpgs = fs.readdirSync(DL).filter((n) => n.endsWith('.jpg'));
  assert.equal(jpgs.length, 1, '应落盘 1 张图片');
  assert.equal(md5File(path.join(DL, jpgs[0])), PHOTO_MD5, '图片字节应与源一致');
  await page.click('#queue-close');

  // 5) 批量解析 + 批量下载
  await page.click('.tab[data-page="batch"]');
  await page.fill('#batch-input', 'https://x.com/a/status/' + TWEET_ID + '\nhttps://x.com/b/status/' + TWEET_ID_2);
  await page.click('#batch-parse');
  await page.waitForFunction(() => document.querySelectorAll('#batch-list .batch-item').length === 2, null, { timeout: 30000 });
  assert.match(await page.locator('#batch-summary').textContent(), /已解析 2 条/, '批量解析应成功 2 条');
  await page.click('#batch-download');
  // 2 条推文 × (2 视频 + 1 图片) = 6 个任务，加上前面已经完成的 2 个
  await waitDone(8);
  const mp4s = fs.readdirSync(DL).filter((n) => n.endsWith('.mp4'));
  assert.equal(mp4s.length, 5, '每条推文 2 个视频全部落盘（含之前 1 个）· 实际: ' + JSON.stringify(fs.readdirSync(DL)));
  const jpgsAfterBatch = fs.readdirSync(DL).filter((n) => n.endsWith('.jpg'));
  assert.equal(jpgsAfterBatch.length, 3, '批量应把图片一起下载（之前 1 张 + 每条 1 张）· 实际: ' + JSON.stringify(fs.readdirSync(DL)));
  await shot('03-batch');
  // 入队后勾选要清空、按钮变灰：否则过一会儿再点一次会把这 6 条再入一遍队
  assert.equal(await page.locator('#batch-download').isDisabled(), true, '批量入队后「批量下载」应不可再点');
  assert.match(await page.locator('#batch-summary').textContent(), /可下载\s*0\s*条/, '批量入队后勾选应清空');
  await page.click('#queue-close');

  // 5.5) 服务端完全忽略 Range（任何请求都回 200 全量）：应识别为不支持分段，
  // 直接走单连接把文件下对，而不是每片都失败、更不能写出体积翻倍的坏文件
  await page.click('.tab[data-page="home"]');
  await page.fill('#link-input', 'https://x.com/mock/status/' + TWEET_ID_BAD);
  await page.click('#parse-btn');
  await page.locator('#result').waitFor({ state: 'visible', timeout: 15000 });
  const badBefore = new Set(fs.readdirSync(DL));
  const doneBefore = await page.locator('#queue-list .queue-status').evaluateAll(nodes => nodes.filter(n => /完成/.test(n.textContent)).length);
  await page.locator('.media-row').first().locator('.dl-one').click();
  await page.waitForFunction((n) => [...document.querySelectorAll('#queue-list .queue-status')].filter(e => /完成/.test(e.textContent)).length > n, doneBefore, { timeout: 60000 });
  const badAdded = fs.readdirSync(DL).filter((n) => !badBefore.has(n));
  assert.equal(badAdded.length, 1, '忽略 Range 的源应回退单连接并落盘 1 个文件 · 实际: ' + JSON.stringify(badAdded));
  assert.equal(md5File(path.join(DL, badAdded[0])), HIGH_MD5, '回退单连接后字节应仍与源一致');
  assert.equal(fs.statSync(path.join(DL, badAdded[0])).size, HIGH.length, '不应出现体积翻倍的损坏文件');
  assert.ok(!fs.readdirSync(DL).some((n) => n.startsWith('.xvd-tmp-')), '完成后临时目录应清理');
  await shot('03b-range-fallback');
  await page.click('#queue-close');

  // 5.5b) 探测假装支持分段、分片请求却回 200：必须自动降级单连接，而不是判失败
  await page.fill('#link-input', 'https://x.com/mock/status/' + TWEET_ID_LIAR);
  await page.click('#parse-btn');
  await page.locator('#result').waitFor({ state: 'visible', timeout: 15000 });
  const liarBefore = new Set(fs.readdirSync(DL));
  const doneBefore2 = await page.locator('#queue-list .queue-status').evaluateAll(nodes => nodes.filter(n => /完成/.test(n.textContent)).length);
  await page.locator('.media-row').first().locator('.dl-one').click();
  await page.waitForFunction((n) => [...document.querySelectorAll('#queue-list .queue-status')].filter(e => /完成/.test(e.textContent)).length > n, doneBefore2, { timeout: 60000 });
  const liarAdded = fs.readdirSync(DL).filter((n) => !liarBefore.has(n));
  assert.equal(liarAdded.length, 1, '假支持分段的源应降级单连接并落盘 1 个文件 · 实际: ' + JSON.stringify(liarAdded));
  assert.equal(md5File(path.join(DL, liarAdded[0])), HIGH_MD5, '降级后字节应与源一致');
  assert.ok(liarChunks >= 2, '应真的发起过分片请求才发现不支持 · 实际: ' + liarChunks);
  await shot('03c-range-degrade');
  await page.click('#queue-close');

  // 5.6) 边界用例：单连接续传 / 忽略 Range 重下 / 暂停后继续
  await page.fill('#link-input', 'https://x.com/mock/status/' + TWEET_ID_EDGE);
  await page.click('#parse-btn');
  await page.locator('#result').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('.media-row').count(), 3, '边界推文应有 3 个视频');

  const mp4Set = function () { return new Set(fs.readdirSync(DL).filter((n) => n.endsWith('.mp4'))); };
  const addedMp4 = function (before) { return fs.readdirSync(DL).filter((n) => n.endsWith('.mp4') && !before.has(n)); };
  const firstCard = function () { return page.locator('#queue-list .queue-card').first(); };
  // 全局完成计数会被前面的用例推高，这里改为直接等「磁盘上出现这一个文件」，
  // 避免 waitDone(n) 被历史任务立即满足导致抢跑
  const waitFile = async function (fn, label) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (fn()) return;
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('等待落盘超时：' + label);
  };

  // 5.6a 单连接（3 MB）中途断线：应续传，且不重复写入
  let beforeSet = mp4Set();
  await page.locator('.media-row').nth(0).locator('.dl-one').click();
  await waitFile(() => addedMp4(beforeSet).length === 1, '单连接断线续传');
  let added = addedMp4(beforeSet);
  assert.equal(added.length, 1, '单连接任务应只落盘 1 个文件 · 实际: ' + JSON.stringify(added));
  assert.equal(md5File(path.join(DL, added[0])), SMALL_MD5, '单连接断线续传后字节应与源一致');
  await page.click('#queue-close');

  // 5.6b 服务器忽略 Range + 中途断线：必须清空重下，不能把整份文件追加两遍
  beforeSet = mp4Set();
  await page.locator('.media-row').nth(1).locator('.dl-one').click();
  await waitFile(() => addedMp4(beforeSet).length === 1, '忽略 Range 重下');
  added = addedMp4(beforeSet);
  assert.equal(added.length, 1, '忽略 Range 的任务应只落盘 1 个文件 · 实际: ' + JSON.stringify(added));
  assert.equal(md5File(path.join(DL, added[0])), NORANGE_MD5, '忽略 Range 断线后应从头重下且字节一致');
  await page.click('#queue-close');

  // 5.6c 下载中暂停 → 继续：进度保留、字节一致、任务不能卡住或报「下载不完整」
  beforeSet = mp4Set();
  await page.locator('.media-row').nth(2).locator('.dl-one').click();
  await page.waitForFunction(() => {
    const card = document.querySelector('#queue-list .queue-card');
    return card && /下载中/.test(card.querySelector('.queue-status').textContent);
  }, null, { timeout: 15000 });
  await firstCard().locator('button:has-text("暂停")').click();
  await page.waitForFunction(() => {
    const card = document.querySelector('#queue-list .queue-card');
    return card && /已暂停/.test(card.querySelector('.queue-status').textContent);
  }, null, { timeout: 15000 });
  await firstCard().locator('button:has-text("继续")').click();
  await waitFile(() => addedMp4(beforeSet).length === 1, '暂停后继续');
  added = addedMp4(beforeSet);
  assert.equal(added.length, 1, '暂停后继续应只落盘 1 个文件 · 实际: ' + JSON.stringify(added));
  assert.equal(md5File(path.join(DL, added[0])), PAUSE_MD5, '暂停后继续的字节应与源一致');
  await page.click('#queue-close');
  // 5.7) 未知总长 + 提前收流；续传起点被服务端无视。两个都会产出「看起来完成、其实坏掉」的文件
  await page.fill('#link-input', 'https://x.com/mock/status/' + TWEET_ID_EDGE2);
  await page.click('#parse-btn');
  await page.locator('#result').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('.media-row').count(), 2, '边界推文 2 应有 2 个视频');

  // 5.7a 探测没总量、首次拉流提前正常收尾：必须补出总长并续传补齐，不能交半截文件
  beforeSet = mp4Set();
  await page.locator('.media-row').nth(0).locator('.dl-one').click();
  await waitFile(() => addedMp4(beforeSet).length === 1, '未知总长 + 提前断流');
  added = addedMp4(beforeSet);
  assert.equal(added.length, 1, '未知总长任务应只落盘 1 个文件 · 实际: ' + JSON.stringify(added));
  assert.equal(fs.statSync(path.join(DL, added[0])).size, NOLEN.length, '声明长度却没发完时，必须续传补齐而不是交半截文件');
  assert.equal(md5File(path.join(DL, added[0])), NOLEN_MD5, '补齐后字节应与源一致');
  await page.click('#queue-close');

  // 5.7b 续传请求被服务端无视起点（206 却从 0 开始）：必须清空重下，不能追加出坏文件
  beforeSet = mp4Set();
  await page.locator('.media-row').nth(1).locator('.dl-one').click();
  await waitFile(() => addedMp4(beforeSet).length === 1, '续传起点被无视');
  added = addedMp4(beforeSet);
  assert.equal(added.length, 1, '起点不符的任务应只落盘 1 个文件 · 实际: ' + JSON.stringify(added));
  assert.equal(fs.statSync(path.join(DL, added[0])).size, OFFSET_LIE.length, '起点不符时应清空重下，不能出现体积翻倍的坏文件');
  assert.equal(md5File(path.join(DL, added[0])), OFFSET_LIE_MD5, '清空重下后字节应与源一致');
  await page.click('#queue-close');
  await shot('03d-single-resume-guard');
  assert.ok(!fs.readdirSync(DL).some((n) => n.startsWith('.xvd-tmp-')), '边界用例后不应留下临时目录');
  assert.ok(!fs.readdirSync(DL).some((n) => n.endsWith('.xvd-merge')), '合并临时文件应被改名或清理');

  // 6) 设置页与主题
  await page.click('.tab[data-page="settings"]');
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#concurrency').inputValue(), '3');
  assert.equal(await page.locator('#threads').inputValue(), '4');
  await page.click('#theme-toggle');
  assert.equal(await page.getAttribute('body', 'data-theme'), 'light', '主题切换应生效');
  await page.click('#theme-toggle');
  await page.waitForTimeout(300);
  await shot('04-settings');

  // 7) 记录页（若当前为浅色先切回深色）
  if ((await page.getAttribute('body', 'data-theme')) === 'light') await page.click('#theme-toggle');
  await page.waitForTimeout(300);
  await page.click('.tab[data-page="history"]');
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history-item').length >= 8, null, { timeout: 10000 });
  const histNames = await page.locator('.history-name').allTextContents();
  assert.ok(histNames.every((n) => n.trim().length > 0), '历史记录应有文件名');
  await shot('05-history');

  // 8) 文件被外部删除后，记录要标记为「文件已删除」而不是假装能打开
  fs.rmSync(path.join(DL, jpgs[0]));
  await page.click('.tab[data-page="settings"]');
  await page.click('.tab[data-page="history"]');
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history-item.is-missing').length >= 1, null, { timeout: 10000 });
  assert.match(await page.locator('#history-list .history-item.is-missing').first().textContent(), /文件已删除/, '应提示文件已删除');
  await page.waitForTimeout(400);
  await shot('05b-history-missing');

  // 8b) 历史里「文件已删除」的记录能直接重新下载，落回原文件名且字节一致
  const deletedJpg = jpgs[0];
  assert.ok(!fs.existsSync(path.join(DL, deletedJpg)), '前置条件：该文件应已被删除');
  await page.locator('#history-list .history-item.is-missing').first().locator('button.redl').click();
  await waitFile(() => fs.existsSync(path.join(DL, deletedJpg)) && md5File(path.join(DL, deletedJpg)) === PHOTO_MD5, '历史记录重新下载');
  assert.ok(fs.existsSync(path.join(DL, deletedJpg)), '重新下载应落回原文件名');
  assert.equal(md5File(path.join(DL, deletedJpg)), PHOTO_MD5, '重新下载的字节应与源一致');
  await page.waitForTimeout(800);
  await shot('05c-history-redownload');

  // 8c) 「清空记录」要二次确认：第一次点击只进入确认态，再点一次才真清空，避免误触抹掉整份记录
  // 8b 重新下载会自动弹出队列浮层盖在记录页右侧，先把浮层收起来再点右上角的清空按钮
  await page.click('#queue-close');
  await page.waitForTimeout(200);
  const histBeforeClear = await page.locator('#history-list .history-item').count();
  await page.click('#history-clear');
  assert.equal((await page.locator('#history-clear').textContent()).trim(), '再点一次确认清空', '第一次点击应进入确认态');
  assert.equal(await page.locator('#history-list .history-item').count(), histBeforeClear, '第一次点击不应清空记录');
  await page.click('#history-clear');
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history-item').length === 0, null, { timeout: 5000 });
  assert.equal(await page.locator('#history-empty').isVisible(), true, '清空后应显示空状态');

  // 9) 「清理已完成」要真正回收主进程里的任务表，否则长会话会一直攒着标题与路径
  const beforeClear = await page.evaluate(() => window.xvd.downloadList());
  assert.ok(beforeClear.ok && beforeClear.list.length >= 10, '清理前应有一批已完成任务 · 实际: ' + (beforeClear.list || []).length);
  const cleared = await page.evaluate(() => window.xvd.downloadClearDone());
  const afterClear = await page.evaluate(() => window.xvd.downloadList());
  assert.ok(cleared.ok && cleared.removed.length >= 10, '应回收已结束的任务 · 实际: ' + JSON.stringify(cleared));
  assert.equal(afterClear.list.length, 0, '回收后主进程任务表应为空 · 实际: ' + JSON.stringify(afterClear.list.map(t => t.status)));

  // 10) 关掉应用不丢任务：退出时保留断点并落盘，重启后恢复成「已暂停」，点继续能接着下
  await page.click('.tab[data-page="home"]');
  await page.fill('#link-input', 'https://x.com/mock/status/' + TWEET_ID_EDGE);
  await page.click('#parse-btn');
  await page.locator('#result').waitFor({ state: 'visible', timeout: 15000 });
  beforeSet = mp4Set();
  await page.locator('.media-row').nth(2).locator('.dl-one').click();
  await page.waitForFunction(() => {
    const card = document.querySelector('#queue-list .queue-card');
    return card && /下载中/.test(card.querySelector('.queue-status').textContent);
  }, null, { timeout: 15000 });
  await page.waitForTimeout(1200);
  const inflight = (await page.evaluate(() => window.xvd.downloadList())).list.filter((t) => t.status === 'downloading')[0];
  assert.ok(inflight && inflight.received > 0, '退出前应已下了一部分 · 实际: ' + JSON.stringify(inflight));
  const savedQueue = JSON.parse(fs.readFileSync(path.join(DATA, 'queue.json'), 'utf8'));
  assert.ok(savedQueue.tasks.length >= 1, '退出前未完成任务应已落盘 · 实际: ' + JSON.stringify(savedQueue));
  await app.close();

  const boot2 = await launch();
  const page2 = boot2.page;
  const list2 = (await page2.evaluate(() => window.xvd.downloadList())).list;
  const paused = list2.filter((t) => t.status === 'paused');
  assert.equal(paused.length, 1, '重启后应恢复成 1 个已暂停任务 · 实际: ' + JSON.stringify(list2));
  assert.ok(paused[0].received > 0, '恢复的任务要带断点进度，不能从 0 开始 · 实际: ' + paused[0].received);
  assert.ok(paused[0].restored, '恢复的任务应有 restored 标记');
  await shotOf(boot2.app, '06-restored-queue');
  await page2.waitForFunction(() => {
    const card = document.querySelector('#queue-list .queue-card');
    return card && /上次未完成/.test(card.querySelector('.queue-status').textContent);
  }, null, { timeout: 10000 });
  await page2.locator('#queue-list .queue-card').first().locator('button:has-text("继续")').click();
  // 续传接手后 restored 标记要同步清掉：此时再暂停一次，卡片不能还挂着「上次未完成」
  await page2.waitForFunction(() => {
    const card = document.querySelector('#queue-list .queue-card');
    return card && /下载中/.test(card.querySelector('.queue-status').textContent);
  }, null, { timeout: 10000 });
  await page2.locator('#queue-list .queue-card').first().locator('button:has-text("暂停")').click();
  await page2.waitForFunction(() => {
    const card = document.querySelector('#queue-list .queue-card');
    return card && /已暂停/.test(card.querySelector('.queue-status').textContent);
  }, null, { timeout: 10000 });
  const pausedAgainText = await page2.locator('#queue-list .queue-card').first().locator('.queue-status').textContent();
  assert.ok(!/上次未完成/.test(pausedAgainText), '接手续传后再暂停不应还挂「上次未完成」· 实际: ' + pausedAgainText);
  await page2.locator('#queue-list .queue-card').first().locator('button:has-text("继续")').click();
  await waitFile(() => addedMp4(beforeSet).length === 1, '重启后继续下载');
  added = addedMp4(beforeSet);
  assert.equal(added.length, 1, '重启续传应只落盘 1 个文件 · 实际: ' + JSON.stringify(added));
  assert.equal(fs.statSync(path.join(DL, added[0])).size, PAUSE.length, '重启续传后文件应完整');
  assert.equal(md5File(path.join(DL, added[0])), PAUSE_MD5, '重启续传后字节应与源一致');
  await page2.waitForTimeout(1600);
  const queueAfter = JSON.parse(fs.readFileSync(path.join(DATA, 'queue.json'), 'utf8'));
  assert.equal(queueAfter.tasks.length, 0, '任务下完后队列文件不应再留着它 · 实际: ' + JSON.stringify(queueAfter.tasks));
  assert.ok(!fs.readdirSync(DL).some((n) => n.startsWith('.xvd-tmp-')), '重启续传完成后不应留下临时目录');
  // 11) 同一媒体重复入队：复用进行中的任务，不能下第二遍、也不能多出 (1) 文件
  const dupUrl = base + '/media/slow.mp4';
  const dup1 = await page2.evaluate((u) => window.xvd.downloadAdd({ url: u, filename: 'dup-test.mp4', dedupe: true }), dupUrl);
  const dup2 = await page2.evaluate((u) => window.xvd.downloadAdd({ url: u, filename: 'dup-test.mp4', dedupe: true }), dupUrl);
  assert.ok(dup1.ok && dup2.ok, '两次添加入队都应返回成功 · 实际: ' + JSON.stringify([dup1, dup2]));
  assert.equal(dup2.duplicate, true, '同一 URL 重复添加必须被识别为重复');
  assert.equal(dup2.id, dup1.id, '重复添加应复用同一个任务 id');
  const dupList = (await page2.evaluate(() => window.xvd.downloadList())).list.filter((t) => t.filename === 'dup-test.mp4');
  assert.equal(dupList.length, 1, '同一 URL 只应有一个任务 · 实际: ' + JSON.stringify(dupList.map((t) => t.id)));
  await page2.evaluate((id) => window.xvd.downloadCancel(id), dup1.id);
  await page2.waitForTimeout(500);
  assert.ok(!fs.readdirSync(DL).some((n) => n.startsWith('dup-test')), '取消后不应留下重复下载的文件 · 实际: ' + JSON.stringify(fs.readdirSync(DL)));

  // 12) 队列里已取消 / 失败的任务点「移除」要真的从主进程任务表里删掉，
  //     否则下一次推送全量列表时卡片又会长回来
  // 队列浮层在任务推送时会自动展开，这里只在收起状态下点开，避免把它点没了
  await page2.evaluate(() => {
    if (document.getElementById('queue-panel').hidden) document.getElementById('rail-queue').click();
  });
  await page2.locator('#queue-panel').waitFor({ state: 'visible', timeout: 5000 });
  const cancelCard = page2.locator('.queue-card').filter({ hasText: 'dup-test.mp4' }).first();
  await cancelCard.locator('button', { hasText: '移除' }).click();
  await page2.waitForTimeout(600);
  const remainCards = await page2.locator('.queue-card').filter({ hasText: 'dup-test.mp4' }).count();
  assert.equal(remainCards, 0, '移除后卡片应消失');
  const afterRemove = (await page2.evaluate(() => window.xvd.downloadList())).list.filter((t) => t.filename === 'dup-test.mp4');
  assert.equal(afterRemove.length, 0, '主进程任务表里也不应残留 · 实际: ' + JSON.stringify(afterRemove.map((t) => t.status)));

  // 13) 设置写入要收敛：手改 / 写脏的字段不能直接生效（并发 99、线程 0、未知解析源、乱填代理）
  const clamped = await page2.evaluate(() => window.xvd.settingsSet({ concurrency: 99, threads: 0, apiSource: 'weibo', proxyMode: 'custom', proxyUrl: '不是代理' }));
  assert.ok(clamped.ok, '设置应写入成功');
  assert.equal(clamped.settings.concurrency, 8, '并发数应收到上限 8 · 实际: ' + clamped.settings.concurrency);
  assert.equal(clamped.settings.threads, 1, '线程数不得为 0 · 实际: ' + clamped.settings.threads);
  assert.equal(clamped.settings.apiSource, 'auto', '未知解析源应回落到自动 · 实际: ' + clamped.settings.apiSource);
  assert.equal(clamped.settings.proxyUrl, '', '不像代理的地址应被清空 · 实际: ' + clamped.settings.proxyUrl);
  await page2.evaluate(() => window.xvd.settingsSet({ concurrency: 3, threads: 4, proxyMode: 'system' }));
  const back = (await page2.evaluate(() => window.xvd.settingsGet())).settings;
  assert.equal(back.concurrency, 3, '设置能改回原值');

  // 14) 探测阶段点「暂停」要立刻生效：探测请求必须能被 abort 掉并马上让出并发名额，
  //     不能占着名额等 15 秒超时（mock 的 slowprobe 要 8 秒才回探测响应）
  await page2.evaluate(() => window.xvd.settingsSet({ concurrency: 1 }));
  const slow = await page2.evaluate((u) => window.xvd.downloadAdd({ url: u, filename: 'slowprobe-test.mp4' }), base + '/media/slowprobe.mp4');
  await page2.waitForFunction(async (id) => {
    const r = await window.xvd.downloadList();
    const t = r.list.find((x) => x.id === id);
    return !!(t && t.status === 'downloading');
  }, slow.id, { timeout: 5000 });
  const tPause = Date.now();
  await page2.evaluate((id) => window.xvd.downloadPause(id), slow.id);
  await page2.evaluate((u) => window.xvd.downloadAdd({ url: u, filename: 'after-pause.mp4' }), base + '/media/norange.mp4');
  await waitFile(() => fs.existsSync(path.join(DL, 'after-pause.mp4')), '暂停探测中的任务后排队任务应立刻开始');
  const pausedElapsed = Date.now() - tPause;
  assert.ok(pausedElapsed < 5000, '暂停后应立即让出并发名额（慢探测延迟 8 秒）· 实际耗时 ' + pausedElapsed + 'ms');
  assert.equal(md5File(path.join(DL, 'after-pause.mp4')), NORANGE_MD5, '被放行的任务字节应与源一致');
  await page2.evaluate((id) => window.xvd.downloadCancel(id), slow.id);
  await page2.waitForTimeout(400);
  await page2.evaluate(() => window.xvd.settingsSet({ concurrency: 3 }));

  await boot2.app.close();

  assert.equal(dropCount, 1, '断线重试场景应被真实触发');
  server.close();
  console.log('PASS: 解析 / 分片下载 / 取消 / 图片 / 批量 / 设置 / 历史 / 单连接续传 / 忽略 Range 重下 / 暂停继续 / 未知总长补齐 / 续传起点校验 / 重启断点续传 / 重复入队去重 / 历史重新下载 / 外链不新开窗口 / 队列移除 / 批量去勾 / 设置收敛 / 清空记录二次确认 / 慢探测暂停让位 全链路通过');
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch(async function (e) {
  console.error('FAIL:', e && e.stack || e);
  try { server.close(); } catch (x) { }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (x) { }
  process.exit(1);
});
