/* ============================================================
 * X 视频下载器 · 纯逻辑核心（可单元测试）
 * 链接解析、syndication token、媒体变体归一化、文件名清洗
 * ============================================================ */
'use strict';

const LINK_RE = /(?:^|\/)(?:i\/web\/)?status\/(\d{2,25})/i;

function extractTweetId(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  if (/^\d{2,25}$/.test(s)) return s;
  const m = LINK_RE.exec(s);
  if (m) return m[1];
  const m2 = /[?&]id=(\d{2,25})/.exec(s);
  return m2 ? m2[1] : '';
}

function syndicationToken(id) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

function parseVariantQuality(url, v) {
  let w = Number(v && v.width) || 0;
  let h = Number(v && v.height) || 0;
  if ((!w || !h) && typeof url === 'string') {
    const m = /\/vid\/(\d+)x(\d+)\//.exec(url);
    if (m) { w = Number(m[1]); h = Number(m[2]); }
  }
  const ext = (/\.m3u8(?:$|\?)/i.test(url || '') ? 'm3u8' : (/\.mp4(?:$|\?)/i.test(url || '') ? 'mp4' : 'bin'));
  const bitrate = Number(v && v.bitrate) || 0;
  // 竖屏视频以短边作为「p」值，避免出现 1280p 这种反直觉标签
  const shortSide = w && h ? Math.min(w, h) : h;
  const label = h ? (shortSide + 'p' + (w ? ' · ' + w + '×' + h : '')) : (bitrate ? (Math.round(bitrate / 1000) + ' kbps') : '默认画质');
  return {
    url: String(url || ''),
    kind: ext,
    bitrate,
    width: w,
    height: h,
    label: label + (bitrate ? ' · ' + (bitrate / 1000000).toFixed(1) + ' Mbps' : ''),
    contentType: (v && v.content_type) || ''
  };
}

function normalizeMediaVideos(list) {
  const out = [];
  (list || []).forEach(function (m, idx) {
    if (!m) return;
    const thumb = m.thumbnail_url || m.thumbnail || '';
    const duration = Number(m.duration) || 0;
    const variants = [];
    (m.variants || []).forEach(function (v) {
      if (!v || !v.url) return;
      const q = parseVariantQuality(v.url, v);
      if (q.kind === 'm3u8') return;
      if (!variants.some(function (x) { return x.url === q.url; })) variants.push(q);
    });
    if (!variants.length && m.url && /\.mp4(?:$|\?)/i.test(m.url)) {
      variants.push(parseVariantQuality(m.url, { width: (m.size || {}).width, height: (m.size || {}).height }));
    }
    if (!variants.length) return;
    variants.sort(function (a, b) { return b.bitrate - a.bitrate; });
    out.push({
      kind: (String(m.type || '').toLowerCase() === 'gif' || String(m.type || '').toLowerCase() === 'animated_gif') ? 'gif' : 'video',
      index: idx + 1,
      thumb: thumb,
      duration: duration || Math.round((Number(m.duration_millis) || 0) / 1000),
      variants: variants
    });
  });
  return out;
}

function fromFx(data) {
  const t = data && (data.tweet || data);
  if (!t || !t.id) return null;
  const author = t.author || {};
  const media = t.media || {};
  const videos = normalizeMediaVideos(media.videos);
  const photos = [];
  (media.photos || []).forEach(function (p) {
    if (!p || !p.url) return;
    photos.push({ kind: 'photo', url: originalPhotoUrl(p.url), thumb: p.url, ext: photoExt(p.url), width: Number(p.width) || 0, height: Number(p.height) || 0 });
  });
  return {
    source: 'fxtwitter',
    id: String(t.id),
    url: t.url || ('https://x.com/i/status/' + t.id),
    text: t.text || '',
    author: { name: author.name || '', screenName: author.screen_name || '', avatar: author.avatar_url || '' },
    createdAt: t.created_at || '',
    stats: { likes: t.likes || 0, replies: t.replies || 0, retweets: t.retweets || 0, views: t.views || 0 },
    videos: videos,
    photos: photos,
    hasMedia: videos.length + photos.length > 0,
    isNote: !!t.is_note_tweet
  };
}

function fromSyndication(data) {
  if (!data || !data.id_str) return null;
  const author = data.user || {};
  const vids = [];
  const photos = [];
  (data.mediaDetails || []).forEach(function (m, idx) {
    if (!m) return;
    if (m.type === 'video' || m.type === 'animated_gif') {
      const info = m.video_info || {};
      const variants = [];
      (info.variants || []).forEach(function (v) {
        if (!v || !v.url) return;
        const q = parseVariantQuality(v.url, v);
        if (q.kind === 'm3u8') return;
        if (!variants.some(function (x) { return x.url === q.url; })) variants.push(q);
      });
      if (!variants.length) return;
      variants.sort(function (a, b) { return b.bitrate - a.bitrate; });
      vids.push({
        kind: m.type === 'animated_gif' ? 'gif' : 'video',
        index: idx + 1,
        thumb: m.media_url_https || '',
        duration: Math.round((Number(info.duration_millis) || 0) / 1000),
        variants: variants
      });
    } else if (m.type === 'photo' && m.media_url_https) {
      photos.push({ kind: 'photo', url: originalPhotoUrl(m.media_url_https), thumb: m.media_url_https, ext: photoExt(m.media_url_https), width: (m.original_info || {}).width || 0, height: (m.original_info || {}).height || 0 });
    }
  });
  return {
    source: 'syndication',
    id: String(data.id_str),
    url: 'https://x.com/' + (author.screen_name || 'i') + '/status/' + data.id_str,
    text: data.text || '',
    author: { name: author.name || '', screenName: author.screen_name || '', avatar: author.profile_image_url_https || '' },
    createdAt: data.created_at || '',
    stats: { likes: data.favorite_count || 0, replies: data.conversation_count || 0, retweets: data.retweet_count || 0, views: 0 },
    videos: vids,
    photos: photos,
    hasMedia: vids.length + photos.length > 0,
    isNote: false
  };
}

// X 的图片 CDN 默认给缩略规格（name=small/medium），只有显式 name=orig 才是原始分辨率。
// 官方 syndication 接口返回的 media_url_https 不带任何 name 参数，等于拿到中等尺寸，
// 与「图片原图」的承诺不符，这里统一补上 name=orig。
function originalPhotoUrl(url) {
  const s = String(url || '');
  if (!s) return s;
  if (/[?&]name=[^&]*/.test(s)) return s.replace(/([?&])name=[^&]*/, '$1name=orig');
  if (!/^https?:/i.test(s)) return s;
  return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'name=orig';
}

// 分片响应必须真的是 206 且起点与请求一致。
// 有的 CDN 会忽略 Range 直接回 200 + 整个文件，若照单全收就会把整段写进某个分片，
// 合并后得到体积翻倍的坏文件——宁可直接报错，也不产出坏数据。
function parseContentRange(value) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value || '').trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? 0 : Number(m[3]) };
}

function isRangeResponseOk(status, contentRange, start) {
  if (Number(status) !== 206) return false;
  const range = parseContentRange(contentRange);
  return !!range && range.start === Number(start) && range.end >= range.start;
}

// Windows 文件名遇到半个代理对（emoji 被截断）会直接报错，这里按码点截断并清掉孤立代理项
function truncateSafe(text, max) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return out;
}

function stripLoneSurrogates(text) {
  return String(text || '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
    .replace(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '$1');
}

function safeName(name) {
  const cleaned = stripLoneSurrogates(String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim());
  return truncateSafe(cleaned, 120) || 'x-video';
}

function estimateBytes(durationSec, bitrate) {
  const dur = Number(durationSec) || 0;
  const br = Number(bitrate) || 0;
  if (!dur || !br) return 0;
  return Math.round(br * dur / 8);
}

// X 的图片直链用 ?format= 决定真实格式（jpg/png/webp），一律存成 .jpg 会让
// 系统用错关联程序打开。这里按 format 参数推断扩展名，取不到再看路径后缀。
function photoExt(url) {
  const s = String(url || '');
  const m = /[?&]format=([a-z0-9]+)/i.exec(s);
  const fmt = m ? m[1].toLowerCase() : '';
  if (fmt === 'jpeg' || fmt === 'jpg') return '.jpg';
  if (fmt === 'png' || fmt === 'webp' || fmt === 'gif') return '.' + fmt;
  const e = /\.(jpe?g|png|webp|gif)(?:$|\?)/i.exec(s);
  if (e) return '.' + (e[1].toLowerCase() === 'jpeg' ? 'jpg' : e[1].toLowerCase());
  return '.jpg';
}

// 历史记录 ID：不能用任务序号（每次启动都从 t1 开始，重启后新旧记录会重号，
// 删一条会把同号的其他记录一起删掉）。
function makeRecordId(now, rand) {
  const t = Number(now) || Date.now();
  const r = typeof rand === 'number' ? rand : Math.random();
  return t.toString(36) + '-' + Math.floor(r * 1679616).toString(36);
}

// 分片下载的前提是服务端真的支持 Range。CDN / 代理有时会声称支持、实际把
// Range 头丢掉直接回 200，这时多线程分片只会全部失败；应退回单连接。
function decideChunked(total, threads, rangesSupported, limit) {
  const size = Number(total) || 0;
  if (rangesSupported === false) return false;
  if (size <= (limit || 6 * 1024 * 1024)) return false;
  return Math.max(1, Number(threads) || 1) > 1;
}

// 单连接续传时，服务端必须按请求的起点返回 206。有的 CDN 会无视 start，
// 永远从 0 开始回 206——若照单全收往后追加，整份内容就会被写进文件中间，
// 得到一个又大又坏的文件。这种情况只能清空重下。
function resumePlan(status, contentRange, offset) {
  const off = Number(offset) || 0;
  if (!off) return 'append';                    // 从头开始，怎么回都能直接追加
  if (Number(status) !== 206) return 'restart';  // 200 = 忽略 Range
  const range = parseContentRange(contentRange);
  if (!range) return 'restart';                 // 206 却不给起点，无法确认，按忽略处理
  return range.start === off ? 'append' : 'restart';
}

// 探测没拿到总量时（206 不带 Content-Range），这次响应自己就带着答案：
// Content-Range 的总长，或者 Content-Length(= 本段剩余字节)。补上它才能判断下完没有，
// 否则提前收流会被当成「完成」，把半截文件交给用户。
function totalFromHeaders(status, contentRange, contentLength, received) {
  const range = parseContentRange(contentRange);
  if (range && range.total > 0) return range.total;
  const len = Number(contentLength) || 0;
  const got = Number(received) || 0;
  if (len > 0) return got + len;
  return 0;
}

// ---------------- 设置归一化 ----------------
// settings.json 是纯文本，可能被手改、被旧版本写脏、被半截写入截断。以前这里直接
// Object.assign 合进内存，于是 concurrency 变成 99 就会真的并发起 99 个下载、
// threads 变成 0 会让分片逻辑拿到 0、apiSource 写成别的值会让解析源列表整个为空、
// 代理地址写成一句人话会让所有请求都失败且看不出原因。统一在这里收敛。
function clampInt(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// 允许 host:port / http://host:port / socks5://host:port；其它一律当作没填（回落到系统代理）
function normalizeProxyUrl(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (!/^[a-z0-9]+:\/\//i.test(s)) s = 'http://' + s;
  if (!/^(https?|socks4|socks5|socks):\/\/[^\s/:]+:\d{1,5}$/i.test(s)) return '';
  return s;
}

function normalizeSettings(base, patch) {
  const out = Object.assign({}, base || {});
  if (!patch || typeof patch !== 'object') return out;
  if (typeof patch.downloadDir === 'string' && patch.downloadDir.trim()) out.downloadDir = patch.downloadDir.trim();
  if ('concurrency' in patch) out.concurrency = clampInt(patch.concurrency, 1, 8, out.concurrency || 3);
  if ('threads' in patch) out.threads = clampInt(patch.threads, 1, 8, out.threads || 4);
  if ('proxyMode' in patch && ['system', 'direct', 'custom'].includes(patch.proxyMode)) out.proxyMode = patch.proxyMode;
  if ('proxyUrl' in patch) out.proxyUrl = normalizeProxyUrl(patch.proxyUrl);
  if ('apiSource' in patch && ['auto', 'fxtwitter', 'syndication'].includes(patch.apiSource)) out.apiSource = patch.apiSource;
  if ('nameWithId' in patch) out.nameWithId = !!patch.nameWithId;
  if ('theme' in patch) out.theme = patch.theme === 'light' ? 'light' : 'dark';
  return out;
}

module.exports = {
  extractTweetId,
  syndicationToken,
  parseVariantQuality,
  normalizeMediaVideos,
  fromFx,
  fromSyndication,
  originalPhotoUrl,
  photoExt,
  safeName,
  estimateBytes,
  makeRecordId,
  parseContentRange,
  isRangeResponseOk,
  truncateSafe,
  decideChunked,
  resumePlan,
  totalFromHeaders,
  clampInt,
  normalizeProxyUrl,
  normalizeSettings
};
