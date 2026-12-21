'use strict';

const test = require('node:test');
const assert = require('node:assert');
const core = require('../lib/core');

test('extractTweetId 支持各种链接与纯 ID', function () {
  assert.equal(core.extractTweetId('https://x.com/jack/status/20'), '20');
  assert.equal(core.extractTweetId('https://twitter.com/jack/status/20?s=21'), '20');
  assert.equal(core.extractTweetId('https://mobile.twitter.com/jack/status/1234567890123456789'), '1234567890123456789');
  assert.equal(core.extractTweetId('https://x.com/i/web/status/1234567890123456789'), '1234567890123456789');
  assert.equal(core.extractTweetId('1234567890123456789'), '1234567890123456789');
  assert.equal(core.extractTweetId('https://x.com/jack'), '');
  assert.equal(core.extractTweetId('随便一段文字'), '');
});

test('syndicationToken 与官方算法一致', function () {
  assert.equal(core.syndicationToken('1580661436132757506'), '3txslhgbjje');
});

test('parseVariantQuality 从 URL 推断分辨率与码率', function () {
  const q = core.parseVariantQuality('https://video.twimg.com/ext_tw_video/1/pu/vid/1280x720/abc.mp4?tag=12', { bitrate: 2176000 });
  assert.equal(q.kind, 'mp4');
  assert.equal(q.width, 1280);
  assert.equal(q.height, 720);
  assert.match(q.label, /720p/);
  assert.match(q.label, /2\.2 Mbps/);
});

test('fromFx 归一化视频变体：排序、剔除 m3u8、保留 GIF 类型', function () {
  const data = {
    code: 200,
    tweet: {
      id: '111',
      url: 'https://x.com/a/status/111',
      text: 'hello video',
      author: { name: 'A', screen_name: 'a', avatar_url: 'https://pbs/avatar.jpg' },
      created_at: 'Wed Oct 10 20:19:24 +0000 2018',
      likes: 10, retweets: 2, replies: 1, views: 100,
      media: {
        videos: [
          {
            type: 'video', thumbnail_url: 'https://pbs/thumb.jpg', duration: 30,
            variants: [
              { url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/320x180/a.mp4', bitrate: 256000, width: 320, height: 180, content_type: 'video/mp4' },
              { url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/1280x720/a.mp4', bitrate: 2176000, width: 1280, height: 720, content_type: 'video/mp4' },
              { url: 'https://video.twimg.com/a/playlist.m3u8', content_type: 'application/x-mpegURL' }
            ]
          },
          {
            type: 'gif', thumbnail_url: 'https://pbs/gif.jpg', duration: 5,
            variants: [{ url: 'https://video.twimg.com/g/640x360.mp4', content_type: 'video/mp4' }]
          }
        ],
        photos: [{ url: 'https://pbs/photo.jpg', width: 1200, height: 800 }]
      }
    }
  };
  const t = core.fromFx(data);
  assert.equal(t.id, '111');
  assert.equal(t.videos.length, 2);
  assert.equal(t.videos[0].variants.length, 2, 'm3u8 应被剔除');
  assert.equal(t.videos[0].variants[0].height, 720, '应按码率从高到低排序');
  assert.equal(t.videos[1].kind, 'gif');
  assert.equal(t.photos.length, 1);
  assert.equal(t.hasMedia, true);
});

test('fromSyndication 支持官方结构', function () {
  const data = {
    id_str: '222',
    text: 'synd',
    user: { name: 'B', screen_name: 'b', profile_image_url_https: 'https://pbs/b.jpg' },
    favorite_count: 3,
    mediaDetails: [
      {
        type: 'video', media_url_https: 'https://pbs/t.jpg',
        video_info: { duration_millis: 60000, variants: [{ url: 'https://video.twimg.com/s/720x1280.mp4', bitrate: 1000000, content_type: 'video/mp4' }] }
      },
      { type: 'photo', media_url_https: 'https://pbs/p.jpg', original_info: { width: 800, height: 600 } }
    ]
  };
  const t = core.fromSyndication(data);
  assert.equal(t.id, '222');
  assert.equal(t.videos.length, 1);
  assert.equal(t.videos[0].duration, 60);
  assert.equal(t.photos.length, 1);
});

test('originalPhotoUrl 统一补成原图规格', function () {
  assert.equal(core.originalPhotoUrl('https://pbs.twimg.com/media/abc.jpg'), 'https://pbs.twimg.com/media/abc.jpg?name=orig');
  assert.equal(core.originalPhotoUrl('https://pbs.twimg.com/media/abc.jpg?name=small'), 'https://pbs.twimg.com/media/abc.jpg?name=orig');
  assert.equal(core.originalPhotoUrl('https://pbs.twimg.com/media/abc.jpg?format=jpg&name=medium'), 'https://pbs.twimg.com/media/abc.jpg?format=jpg&name=orig');
  assert.equal(core.originalPhotoUrl(''), '');
  assert.equal(core.originalPhotoUrl('not-a-url'), 'not-a-url');
});

test('fromSyndication 的图片取原图而非中等尺寸', function () {
  const data = {
    id_str: '333',
    user: { screen_name: 'c' },
    mediaDetails: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/x.jpg', original_info: { width: 2048, height: 1365 } }]
  };
  const t = core.fromSyndication(data);
  assert.match(t.photos[0].url, /name=orig$/, '下载地址应为原图');
  assert.equal(t.photos[0].thumb, 'https://pbs.twimg.com/media/x.jpg', '缩略图保留轻量地址');
});

test('photoExt 按 format 参数推断扩展名，不把 png / webp 一律存成 jpg', function () {
  assert.equal(core.photoExt('https://pbs.twimg.com/media/abc?format=png&name=orig'), '.png');
  assert.equal(core.photoExt('https://pbs.twimg.com/media/abc?format=webp&name=orig'), '.webp');
  assert.equal(core.photoExt('https://pbs.twimg.com/media/abc?format=jpeg&name=orig'), '.jpg');
  assert.equal(core.photoExt('https://pbs.twimg.com/media/abc.png'), '.png');
  assert.equal(core.photoExt(''), '.jpg');
});

test('解析结果里的图片带扩展名，供文件名直接使用', function () {
  const t = core.fromFx({
    tweet: {
      id: '444',
      media: { photos: [{ url: 'https://pbs.twimg.com/media/q?format=png&name=small', width: 100, height: 100 }] }
    }
  });
  assert.equal(t.photos[0].ext, '.png');
  assert.match(t.photos[0].url, /name=orig$/, '下载地址仍取原图');
});

test('safeName 过滤非法字符并限长', function () {
  assert.equal(core.safeName('  a/b:c*?  '), 'a b c');
  const long = core.safeName('x'.repeat(200));
  assert.equal(long.length, 120);
  assert.equal(core.safeName(''), 'x-video');
});

test('estimateBytes 按码率与时长估算', function () {
  assert.equal(core.estimateBytes(60, 2000000), 15000000);
  assert.equal(core.estimateBytes(0, 2000000), 0);
});

test('isRangeResponseOk 只认起点匹配的 206', function () {
  assert.equal(core.isRangeResponseOk(206, 'bytes 1000-1999/5000', 1000), true);
  assert.equal(core.isRangeResponseOk(206, 'bytes 0-999/5000', 1000), false, '起点不对不能放行');
  assert.equal(core.isRangeResponseOk(200, '', 0), false, 'CDN 忽略 Range 回 200 必须拒绝');
  assert.equal(core.isRangeResponseOk(206, null, 0), false, '缺 Content-Range 不能放行');
  const r = core.parseContentRange('bytes 10-19/100');
  assert.deepEqual(r, { start: 10, end: 19, total: 100 });
  assert.equal(core.parseContentRange('bytes */100'), null);
});

test('safeName 截断不切坏 emoji', function () {
  const name = 'a' + '😀'.repeat(80);
  const out = core.safeName(name);
  assert.ok(out.length <= 120, '长度不超限');
  assert.doesNotMatch(out, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, '不能留下孤立高代理项');
  assert.doesNotMatch(out, /(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/, '不能留下孤立低代理项');
  assert.equal(core.safeName('😀😀'), '😀😀', '正常 emoji 不应被削');
});

test('decideChunked 只在确实支持 Range 时启用分片', function () {
  const MB = 1024 * 1024;
  assert.equal(core.decideChunked(8 * MB, 4, true), true);
  assert.equal(core.decideChunked(8 * MB, 4, false), false, '服务端忽略 Range 时不走分片');
  assert.equal(core.decideChunked(8 * MB, 4, null), true, '未知时按支持处理');
  assert.equal(core.decideChunked(5 * MB, 4, true), false, '小于阈值走单连接');
  assert.equal(core.decideChunked(8 * MB, 1, true), false, '单线程不分片');
  assert.equal(core.decideChunked(0, 4, true), false, '总长未知不分片');
});

test('resumePlan 只允许「起点匹配」的续传', function () {
  assert.equal(core.resumePlan(206, 'bytes 0-99/1000', 0), 'append', '从头下时直接追加');
  assert.equal(core.resumePlan(200, '', 0), 'append', '从头下时回 200 也可以接受');
  assert.equal(core.resumePlan(206, 'bytes 500-999/1000', 500), 'append', '起点一致可以续传');
  assert.equal(core.resumePlan(206, 'bytes 0-999/1000', 500), 'restart', '无视起点、从 0 开始回必须清空重下');
  assert.equal(core.resumePlan(200, '', 500), 'restart', '续传却回 200 说明忽略 Range');
  assert.equal(core.resumePlan(206, '', 500), 'restart', '206 却不给 Content-Range，无法确认起点');
});

test('totalFromHeaders 在探测没总量时补出真实总长', function () {
  assert.equal(core.totalFromHeaders(206, 'bytes 500-999/1000', '500', 500), 1000, 'Content-Range 的总长优先');
  assert.equal(core.totalFromHeaders(206, '', '700', 0), 700, 'Content-Length 是本段剩余长度');
  assert.equal(core.totalFromHeaders(206, '', '700', 300), 1000, '续传时要加上已收字节');
  assert.equal(core.totalFromHeaders(200, '', '1000', 0), 1000);
  assert.equal(core.totalFromHeaders(206, '', '', 0), 0, '什么头都没有就仍然未知');
});

test('normalizeSettings 收住手改 / 写脏的 settings.json', function () {
  const base = { downloadDir: '/tmp/x', concurrency: 3, threads: 4, proxyMode: 'system', proxyUrl: '', apiSource: 'auto', nameWithId: false, theme: 'dark' };
  const r = core.normalizeSettings(base, { concurrency: 99, threads: 0 });
  assert.equal(r.concurrency, 8, '并发数越界应收到 8');
  assert.equal(r.threads, 1, '线程数不得为 0');
  assert.equal(core.normalizeSettings(base, { concurrency: 'abc' }).concurrency, 3, '非数字应保留原值');
  assert.equal(core.normalizeSettings(base, { apiSource: 'weibo' }).apiSource, 'auto', '未知解析源应回落，否则解析源列表会空掉');
  assert.equal(core.normalizeSettings(base, { proxyMode: 'nope' }).proxyMode, 'system', '未知代理模式应回落');
  assert.equal(core.normalizeSettings(base, { downloadDir: '  ' }).downloadDir, '/tmp/x', '空目录不能覆盖');
  assert.equal(core.normalizeSettings(base, { theme: 'blue' }).theme, 'dark', '未知主题回落到深色');
  assert.equal(core.normalizeSettings(base, null).concurrency, 3, '没传 patch 时原样返回');
});

test('normalizeProxyUrl 只接受像代理的地址', function () {
  assert.equal(core.normalizeProxyUrl('192.168.1.2:7890'), 'http://192.168.1.2:7890', '裸 host:port 补上协议');
  assert.equal(core.normalizeProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(core.normalizeProxyUrl('http://proxy.local:8080'), 'http://proxy.local:8080');
  assert.equal(core.normalizeProxyUrl('随便写点中文'), '', '不像代理就当作没填');
  assert.equal(core.normalizeProxyUrl('192.168.1.2'), '', '缺端口不算代理');
  assert.equal(core.normalizeProxyUrl(''), '');
  assert.equal(core.normalizeProxyUrl(null), '');
});
