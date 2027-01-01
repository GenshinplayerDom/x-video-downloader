/* ============================================================
 * X 视频下载器 · 渲染进程
 * 解析推文 → 选择画质 → 入队下载 → 队列 / 记录 / 设置
 * ============================================================ */
'use strict';

(function () {
  const $ = function (id) { return document.getElementById(id); };
  const api = window.xvd || null;

  const state = {
    settings: null,
    tweet: null,
    mediaSelections: [],
    batch: [],
    tasks: {},
    history: [],
    activePage: 'home'
  };

  const IS_ELECTRON = !!(api && api.isElectron);

  /* ---------------- 工具 ---------------- */
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (!n) return '—';
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }

  function fmtDur(sec) {
    sec = Math.round(Number(sec) || 0);
    if (!sec) return '—';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(text, kind) {
    const el = $('toast');
    el.textContent = text;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.hidden = true; }, 2600);
  }

  // 按码点截断：String.prototype.slice 会从中间劈开 emoji 的代理对，
  // 半个字符传到主进程就成了乱码文件名
  function truncateSafe(s, n) {
    const chars = Array.from(String(s == null ? '' : s));
    return chars.length > n ? chars.slice(0, n).join('') : chars.join('');
  }

  function safeName(s) {
    const raw = String(s || '')
      .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^\.+/, '')
      .trim();
    return truncateSafe(raw, 90);
  }

  function textSnippet(text) {
    const s = safeName(String(text || '').replace(/https?:\/\/\S+/g, '').replace(/[@#]/g, '').trim());
    return truncateSafe(s, 42) || '无正文';
  }

  function dateText(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /* ---------------- 设置 ---------------- */
  function applyTheme(theme) {
    document.body.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
    $('theme-select').value = theme === 'light' ? 'light' : 'dark';
    $('theme-toggle').textContent = theme === 'light' ? '🌙' : '☀️';
  }

  function proxyChipText(s) {
    if (s.proxyMode === 'direct') return '网络：直连';
    if (s.proxyMode === 'custom') return '网络：自定义代理';
    return '网络：跟随系统';
  }

  function apiChipText(s) {
    if (s.apiSource === 'fxtwitter') return '解析源：fxtwitter';
    if (s.apiSource === 'syndication') return '解析源：官方';
    return '解析源：自动';
  }

  function renderSettings(s) {
    $('dir-text').textContent = s.downloadDir || '—';
    $('concurrency').value = String(s.concurrency || 3);
    $('threads').value = String(s.threads || 4);
    $('name-with-id').checked = !!s.nameWithId;
    $('proxy-mode').value = s.proxyMode || 'system';
    $('proxy-url').value = s.proxyUrl || '';
    $('proxy-url-row').hidden = (s.proxyMode || 'system') !== 'custom';
    $('api-source').value = s.apiSource || 'auto';
    $('source-chip').textContent = apiChipText(s);
    $('proxy-chip').textContent = proxyChipText(s);
    applyTheme(s.theme || 'dark');
  }

  // 串行写入，避免快速连点时后到的响应把界面状态覆盖回旧值
  let saveChain = Promise.resolve();
  function saveSettings(patch) {
    if (!IS_ELECTRON) { state.settings = Object.assign({}, state.settings, patch); renderSettings(state.settings); return saveChain; }
    saveChain = saveChain.then(async function () {
      const r = await api.settingsSet(patch);
      if (r && r.ok) { state.settings = r.settings; renderSettings(state.settings); }
    }).catch(function (e) { toast('设置保存失败：' + (e && e.message || e), 'err'); });
    return saveChain;
  }

  async function loadSettings() {
    if (!IS_ELECTRON) {
      state.settings = { downloadDir: '（未连接桌面端）', concurrency: 3, threads: 4, proxyMode: 'system', apiSource: 'auto', theme: 'dark', nameWithId: false };
      renderSettings(state.settings);
      return;
    }
    const r = await api.settingsGet();
    state.settings = (r && r.settings) || {};
    renderSettings(state.settings);
  }

  /* ---------------- 页面切换 ---------------- */
  function showPage(name) {
    state.activePage = name;
    // 队列浮层固定在右侧且层级高于页面，切页时若继续留着，
    // 会把设置/记录页右侧的按钮和下拉框整个盖住，连点击都被它吃掉
    const queuePanel = $('queue-panel');
    if (queuePanel && !queuePanel.hidden) {
      queuePanel.hidden = true;
      document.body.classList.remove('queue-open');
    }
    ['home', 'batch', 'history', 'settings'].forEach(function (p) {
      const page = $(p + '-page');
      if (page) page.hidden = p !== name;
    });
    document.querySelectorAll('.tab').forEach(function (t) {
      const on = t.dataset.page === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (name === 'history') loadHistory();
    if (name === 'settings') renderSettings(state.settings || {});
  }

  /* ---------------- 媒体与估算 ---------------- */
  function estimateBytes(media, variant) {
    const br = Number(variant && variant.bitrate) || 0;
    const dur = Number(media && media.duration) || 0;
    if (!br || !dur) return 0;
    return Math.round(br * dur / 8);
  }

  function buildFilename(tweet, media, variant, index) {
    const author = (tweet.author && tweet.author.screenName) ? '@' + tweet.author.screenName : 'x';
    const snip = textSnippet(tweet.text);
    const idx = (tweet.videos && tweet.videos.length > 1) ? ' p' + (media.index || index || 1) : '';
    const ext = (variant && variant.ext) || (media.kind === 'photo' ? '.jpg' : '.mp4');
    const idPart = (state.settings && state.settings.nameWithId) ? ' [' + tweet.id + ']' : '';
    return (safeName(author + ' - ' + snip + idx) + idPart + ext);
  }

  function renderTweet(tweet) {
    state.tweet = tweet;
    state.mediaSelections = [];

    // 头像 onerror 后会把元素隐藏起来，下一条推文的头像就再也显示不出来了，
    // 所以每次渲染都要先把可见性还原
    const avatar = $('author-avatar');
    avatar.style.visibility = 'visible';
    avatar.onerror = function () { this.style.visibility = 'hidden'; };
    avatar.src = (tweet.author && tweet.author.avatar) || '';
    $('author-name').textContent = (tweet.author && tweet.author.name) || '未知作者';
    $('author-handle').textContent = '@' + ((tweet.author && tweet.author.screenName) || 'unknown');
    $('tweet-date').textContent = dateText(tweet.createdAt);
    $('tweet-open').href = tweet.url || '#';
    const tt = $('tweet-text');
    tt.textContent = tweet.text || '（这条推文没有正文）';
    tt.className = 'tweet-text' + (tweet.text ? '' : ' empty');

    const stats = [];
    if (tweet.stats) {
      if (tweet.stats.likes) stats.push('❤ ' + tweet.stats.likes.toLocaleString());
      if (tweet.stats.retweets) stats.push('🔁 ' + tweet.stats.retweets.toLocaleString());
      if (tweet.stats.replies) stats.push('💬 ' + tweet.stats.replies.toLocaleString());
      if (tweet.stats.views) stats.push('👁 ' + tweet.stats.views.toLocaleString());
    }
    stats.push('来源：' + (tweet.source === 'syndication' ? '官方接口' : 'fxtwitter'));
    $('tweet-stats').textContent = stats.join('   ');

    const list = $('media-list');
    list.innerHTML = '';

    if (!tweet.hasMedia) {
      list.innerHTML = '<div class="empty small"><h3>这条推文没有可下载的媒体</h3><p>只支持视频、动图（GIF）与图片。</p></div>';
    }

    tweet.videos.forEach(function (media, i) {
      const row = document.createElement('div');
      row.className = 'media-row';
      const kindText = media.kind === 'gif' ? '动图 GIF' : '视频';
      const best = media.variants[0];
      row.innerHTML =
        '<img class="media-thumb" alt="" src="' + esc(media.thumb || '') + '">' +
        '<div class="media-body">' +
          '<div class="media-line1">' +
            '<span class="media-kind">' + kindText + '</span>' +
            '<span class="media-name">视频 ' + (i + 1) + '</span>' +
            '<span class="media-duration">' + fmtDur(media.duration) + '</span>' +
          '</div>' +
          '<div class="media-line2">' +
            '<select class="quality-select"></select>' +
            '<span class="media-size"></span>' +
          '</div>' +
        '</div>' +
        '<div class="media-actions">' +
          '<button type="button" class="btn primary dl-one">下载</button>' +
        '</div>';
      list.appendChild(row);

      const sel = row.querySelector('.quality-select');
      media.variants.forEach(function (v, vi) {
        const o = document.createElement('option');
        o.value = String(vi);
        o.textContent = v.label;
        sel.appendChild(o);
      });
      sel.value = '0';

      const sizeEl = row.querySelector('.media-size');
      const updateSize = function () {
        const v = media.variants[Number(sel.value) || 0];
        const bytes = estimateBytes(media, v);
        sizeEl.textContent = bytes ? '预估 ' + fmtBytes(bytes) : '';
      };
      sel.addEventListener('change', updateSize);
      updateSize();

      const thumb = row.querySelector('.media-thumb');
      if (!media.thumb) thumb.style.display = 'none';

      row.querySelector('.dl-one').addEventListener('click', function () {
        const v = media.variants[Number(sel.value) || 0];
        startDownload(tweet, media, v, i, { dedupe: true });
      });
    });

    tweet.photos.forEach(function (photo, i) {
      const row = document.createElement('div');
      row.className = 'media-row';
      row.innerHTML =
        '<img class="media-thumb" alt="" src="' + esc(photo.thumb || photo.url) + '">' +
        '<div class="media-body">' +
          '<div class="media-line1"><span class="media-kind">图片</span>' +
          '<span class="media-name">图片 ' + (i + 1) + '</span>' +
          '<span class="media-duration">' + (photo.width && photo.height ? photo.width + '×' + photo.height : '原图') + '</span></div>' +
          '<div class="media-line2"><span class="media-size">原图直出</span></div>' +
        '</div>' +
        '<div class="media-actions"><button type="button" class="btn primary dl-photo">下载图片</button></div>';
      list.appendChild(row);
      row.querySelector('.dl-photo').addEventListener('click', function () {
        startDownload(tweet, { kind: 'photo', index: i + 1, thumb: photo.thumb }, { url: photo.url, kind: 'jpg', ext: photo.ext || '.jpg' }, i, { dedupe: true });
      });
    });

    // 打开原图 / 外链
    list.querySelectorAll('.media-thumb').forEach(function (img) {
      img.addEventListener('click', function () {
        if (img.getAttribute('src')) window.open(img.getAttribute('src'), '_blank');
      });
    });

    $('empty-tip').hidden = true;
    $('result').hidden = false;
  }

  /* ---------------- 解析 ---------------- */
  function setHint(text, kind) {
    const el = $('parse-hint');
    el.textContent = text || '';
    el.className = 'finder-hint' + (kind ? ' ' + kind : '');
  }

  async function parseLink(input) {
    if (!IS_ELECTRON) throw new Error('请在桌面端应用里使用解析功能');
    const r = await api.parse(String(input || '').trim());
    if (!r || !r.ok) throw new Error((r && r.error) || '解析失败');
    return r.tweet;
  }

  async function doParse() {
    const raw = $('link-input').value.trim();
    if (!raw) { setHint('请先粘贴推文链接或推文 ID', 'bad'); $('link-input').focus(); return; }
    const btn = $('parse-btn');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '解析中…';
    setHint('正在请求推文数据…');
    try {
      const tweet = await parseLink(raw);
      setHint('已解析：' + ((tweet.author && tweet.author.name) || '推文') + '（' + (tweet.videos.length + tweet.photos.length) + ' 个媒体）', 'good');
      renderTweet(tweet);
      if (!tweet.hasMedia) toast('这条推文没有可下载的视频或图片', 'warn');
    } catch (e) {
      setHint((e && e.message) || '解析失败', 'bad');
      $('result').hidden = true;
      $('empty-tip').hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  /* ---------------- 下载 ---------------- */
  async function startDownload(tweet, media, variant, index, opts) {
    if (!IS_ELECTRON) { toast('请在桌面端应用里下载'); return; }
    if (!variant || !variant.url) { toast('这个画质没有可用直链', 'bad'); return; }
    const cfg = {
      url: variant.url,
      filename: buildFilename(tweet, Object.assign({ index: index + 1 }, media), variant, index),
      tweetId: tweet.id,
      title: textSnippet(tweet.text),
      thumb: media.thumb || '',
      threads: state.settings && state.settings.threads,
      // 单条下载连点两下不该入两次队；批量下载不加这个标记
      dedupe: !!(opts && opts.dedupe)
    };
    const r = await api.downloadAdd(cfg);
    if (!r || !r.ok) { toast((r && r.error) || '加入下载队列失败', 'bad'); return; }
    if (r.duplicate) { toast('这个媒体已经在队列里了，没有重复添加', 'warn'); openQueue(true); return; }
    toast('已加入下载队列：' + ((tweet.author && tweet.author.screenName) ? '@' + tweet.author.screenName : '推文') + ' · ' + (media.kind === 'photo' ? '图片' : '视频'), 'ok');
    openQueue(true);
  }

  function downloadAllMedia() {
    const t = state.tweet;
    if (!t) return;
    let queued = 0;
    t.videos.forEach(function (media, i) {
      startDownload(t, media, media.variants[0], i, { dedupe: true });
      queued += 1;
    });
    t.photos.forEach(function (photo, i) {
      startDownload(t, { kind: 'photo', thumb: photo.thumb }, { url: photo.url, kind: 'jpg', ext: photo.ext || '.jpg' }, i, { dedupe: true });
      queued += 1;
    });
    if (!queued) toast('没有可下载的媒体', 'warn');
  }

  /* ---------------- 队列 ---------------- */
  function statusText(task) {
    if (task.status === 'queued') return '排队中';
    if (task.status === 'downloading') {
      const pct = task.total ? Math.floor(task.received * 100 / task.total) : 0;
      return '下载中 ' + pct + '% · ' + fmtBytes(task.received) + (task.total ? ' / ' + fmtBytes(task.total) : '') + (task.speed ? ' · ' + fmtBytes(task.speed) + '/s' : '');
    }
    if (task.status === 'paused') {
      const pct = task.total ? Math.floor(task.received * 100 / task.total) : 0;
      return (task.restored ? '上次未完成 · ' : '') + '已暂停 ' + pct + '% · ' + fmtBytes(task.received) + (task.total ? ' / ' + fmtBytes(task.total) : '');
    }
    if (task.status === 'done') return '完成 · ' + fmtBytes(task.total);
    if (task.status === 'cancelled') return '已取消';
    if (task.status === 'error') return '失败：' + (task.error || '未知错误');
    return task.status;
  }

  // 卡片的按钮组合只跟状态有关，状态没变就不该重建按钮
  function statusKey(task) {
    if (task.status === 'downloading' || task.status === 'queued') return 'run';
    if (task.status === 'paused') return 'paused';
    if (task.status === 'done') return 'done';
    if (task.status === 'error') return 'error';
    if (task.status === 'cancelled') return 'cancelled';
    return 'idle';
  }

  function buildQueueCard() {
    const card = document.createElement('div');
    card.className = 'queue-card';
    card.innerHTML =
      '<div class="queue-top">' +
        '<img class="queue-thumb" alt="" hidden>' +
        '<div class="queue-title">' +
          '<div class="queue-name"></div>' +
          '<div class="queue-status"></div>' +
        '</div>' +
      '</div>' +
      '<div class="queue-bar"><div class="queue-bar-fill" style="width:0%"></div></div>' +
      '<div class="queue-btns"></div>';
    return card;
  }

  function renderQueueButtons(card, task) {
    const btns = card.querySelector('.queue-btns');
    btns.innerHTML = '';
    const addBtn = function (label, cls, fn) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn ghost' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', fn);
      btns.appendChild(b);
    };
    if (task.status === 'downloading' || task.status === 'queued') addBtn('暂停', '', function () { api.downloadPause(task.id); });
    if (task.status === 'paused') addBtn('继续', 'primary', function () { api.downloadResume(task.id); });
    if (['queued', 'downloading', 'paused'].includes(task.status)) addBtn('取消', 'danger', function () { api.downloadCancel(task.id); });
    if (task.status === 'done') {
      addBtn('打开文件', 'primary', function () { api.openFile(task.path); });
      addBtn('所在文件夹', '', function () { api.reveal(task.path); });
    }
    if (task.status === 'error' || task.status === 'cancelled') {
      addBtn('移除', 'danger', async function () {
        // 只删渲染层的缓存没用：主进程会在下一次推送里把整份列表再发回来
        if (IS_ELECTRON) await api.downloadRemove(task.id).catch(function () { });
        delete state.tasks[task.id];
        renderQueue();
      });
    }
  }

  function updateQueueCard(card, task) {
    const thumb = card.querySelector('.queue-thumb');
    if (task.thumb) {
      if (thumb.getAttribute('src') !== task.thumb) thumb.setAttribute('src', task.thumb);
      thumb.hidden = false;
    } else {
      thumb.hidden = true;
    }
    const name = card.querySelector('.queue-name');
    name.textContent = task.filename || '视频任务';
    name.title = task.filename || '';
    const pct = task.total ? Math.min(100, Math.floor(task.received * 100 / task.total)) : (task.status === 'done' ? 100 : 0);
    card.querySelector('.queue-bar-fill').style.width = pct + '%';
    const st = card.querySelector('.queue-status');
    st.textContent = statusText(task);
    st.className = 'queue-status' + (task.status === 'done' ? ' done' : (task.status === 'error' ? ' error' : (task.status === 'paused' ? ' paused' : '')));
    const key = statusKey(task);
    if (card.dataset.btns !== key) { card.dataset.btns = key; renderQueueButtons(card, task); }
  }

  // 原地更新而不是整块重建：以前每 250ms 就把整个列表 innerHTML 重写一遍，
  // 正在点的「暂停」按钮会在 mousedown 与 mouseup 之间被换掉，点击直接丢失
  function renderQueue() {
    const list = $('queue-list');
    const ids = Object.keys(state.tasks);
    const tasks = ids.map(function (id) { return state.tasks[id]; });
    const activeCount = tasks.filter(function (t) { return ['queued', 'downloading', 'paused'].includes(t.status); }).length;
    $('queue-sub').textContent = tasks.length ? ('共 ' + tasks.length + ' 个任务 · 进行中 ' + activeCount + ' 个') : '暂无任务';
    $('queue-empty').hidden = tasks.length > 0;
    $('queue-badge').hidden = activeCount === 0;
    $('queue-badge').textContent = String(activeCount);

    const existing = new Map();
    Array.from(list.children).forEach(function (el) { existing.set(el.dataset.id, el); });
    ids.slice().reverse().forEach(function (id, idx) {
      let card = existing.get(id);
      if (!card) { card = buildQueueCard(); card.dataset.id = id; existing.set(id, card); }
      updateQueueCard(card, state.tasks[id]);
      if (list.children[idx] !== card) list.insertBefore(card, list.children[idx] || null);
    });
    Array.from(list.children).forEach(function (el) {
      if (!state.tasks[el.dataset.id]) el.remove();
    });
  }

  function openQueue(force) {
    const panel = $('queue-panel');
    if (force) panel.hidden = false;
    else panel.hidden = !panel.hidden;
    // 宽窗口下浮层会盖住内容区右侧的下载按钮和提示文字，让内容区跟着让位
    document.body.classList.toggle('queue-open', !panel.hidden);
  }

  function handleUpdate(data) {
    if (!data || !data.id) return;
    state.tasks[data.id] = Object.assign(state.tasks[data.id] || {}, data);
    renderQueue();
    if (data.status === 'done') {
      toast('下载完成：' + (data.filename || ''), 'ok');
      if (state.activePage === 'history') loadHistory();
    }
    if (data.status === 'error') toast('下载失败：' + (data.error || ''), 'bad');
  }

  /* ---------------- 批量 ---------------- */
  function renderBatch() {
    const panel = $('batch-panel');
    const list = $('batch-list');
    panel.hidden = state.batch.length === 0;
    list.innerHTML = '';
    let okCount = 0, selCount = 0;
    state.batch.forEach(function (item, i) {
      const row = document.createElement('div');
      row.className = 'batch-item' + (item.selected ? ' selected' : '') + (item.error ? ' disabled' : '');
      if (!item.error) {
        if (item.selected) selCount += 1;
        okCount += 1;
      }
      const tweet = item.tweet;
      const title = tweet ? ((tweet.author && tweet.author.name) || '推文') + '：' + (tweet.text || '（无正文）') : (item.raw || '');
      const sub = tweet
        ? (tweet.videos.length ? tweet.videos.length + ' 个视频' : '') + (tweet.photos.length ? (tweet.videos.length ? ' · ' : '') + tweet.photos.length + ' 张图片' : '')
        : '解析失败';
      const size = tweet && tweet.videos.length ? ('约 ' + fmtBytes(tweet.videos.reduce(function (n, v) { return n + estimateBytes(v, v.variants[0]); }, 0))) : '';
      row.innerHTML =
        '<input type="checkbox" ' + (item.selected ? 'checked' : '') + (item.error ? ' disabled' : '') + '>' +
        (tweet && tweet.videos[0] && tweet.videos[0].thumb ? '<img class="batch-thumb" alt="" src="' + esc(tweet.videos[0].thumb) + '">' : '<img class="batch-thumb" alt="" src="' + esc(tweet && tweet.author ? tweet.author.avatar : '') + '">') +
        '<div class="batch-body">' +
          '<div class="batch-title" title="' + esc(title) + '">' + esc(title) + '</div>' +
          (item.error ? '<div class="batch-fail">' + esc(item.error) + '</div>' : '<div class="batch-sub"><span>' + esc(sub || '无媒体') + '</span><span>' + esc(tweet ? ('@' + (tweet.author.screenName || '')) : '') + '</span></div>') +
        '</div>' +
        '<div class="batch-side">' + (size ? '<span class="batch-size">' + size + '</span>' : '') + '<span>' + (item.error ? '不可用' : '最高画质') + '</span></div>';
      row.addEventListener('click', function (ev) {
        if (item.error) return;
        if (ev.target && ev.target.tagName === 'INPUT') return;
        item.selected = !item.selected;
        renderBatch();
      });
      const cb = row.querySelector('input');
      if (cb) cb.addEventListener('change', function () {
        item.selected = cb.checked;
        renderBatch();
      });
      list.appendChild(row);
    });
    $('batch-summary').innerHTML = '已解析 <strong>' + okCount + '</strong> 条，可下载 <strong>' + selCount + '</strong> 条';
    // 全选按钮文案跟着状态走，否则点了会「全选」变「全不选」但按钮还写着全选
    const allOn = okCount > 0 && state.batch.every(function (b) { return b.selected || b.error; });
    $('batch-select-all').textContent = allOn ? '取消全选' : '全选';
    $('batch-select-all').disabled = okCount === 0;
    $('batch-download').disabled = selCount === 0;
  }

  async function doBatchParse() {
    const raw = $('batch-input').value;
    const lines = raw.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!lines.length) { toast('请先粘贴至少一条链接', 'warn'); return; }
    if (lines.length > 20) { toast('一次最多解析 20 条，请分批粘贴', 'warn'); return; }
    const btn = $('batch-parse');
    btn.disabled = true;
    const old = btn.textContent;
    state.batch = [];
    renderBatch();
    try {
      for (let i = 0; i < lines.length; i += 1) {
        btn.textContent = '解析中 ' + (i + 1) + '/' + lines.length;
        $('batch-hint').textContent = '正在解析第 ' + (i + 1) + ' 条…';
        try {
          const tweet = await parseLink(lines[i]);
          state.batch.push({ raw: lines[i], tweet: tweet, selected: tweet.hasMedia, error: tweet.hasMedia ? '' : '这条推文没有可下载媒体' });
        } catch (e) {
          state.batch.push({ raw: lines[i], tweet: null, selected: false, error: (e && e.message) || '解析失败' });
        }
        renderBatch();
        await new Promise(function (r) { setTimeout(r, 500); });
      }
      const okCount = state.batch.filter(function (b) { return b.tweet; }).length;
      $('batch-hint').textContent = '解析完成：' + okCount + '/' + lines.length + ' 条可用';
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  let batchDispatching = false;
  function downloadBatch() {
    // 连点两次会把整批任务入两遍队，直接多下一份；入队期间先锁住按钮逻辑
    if (batchDispatching) return;
    batchDispatching = true;
    setTimeout(function () { batchDispatching = false; }, 1200);
    let n = 0;
    state.batch.forEach(function (item) {
      if (!item.selected || !item.tweet) return;
      const t = item.tweet;
      t.videos.forEach(function (media, i) {
        startDownload(t, media, media.variants[0], i);
        n += 1;
      });
      // 与「全部下载」保持一致的媒体范围：勾选一条推文就把它的图片一起带走
      t.photos.forEach(function (photo, i) {
        startDownload(t, { kind: 'photo', thumb: photo.thumb }, { url: photo.url, kind: 'jpg', ext: photo.ext || '.jpg' }, i);
        n += 1;
      });
    });
    if (!n) { toast('没有选中任何可下载的媒体', 'warn'); return; }
    // 入队后把勾选清掉：列表留着勾选状态的话，隔一会儿再点一次「批量下载」
    // 就会把同一批媒体再入一遍队（批量下载不走单条去重）
    state.batch.forEach(function (item) { item.selected = false; });
    renderBatch();
    toast('已加入 ' + n + ' 个下载任务', 'ok');
  }

  /* ---------------- 历史 ---------------- */
  async function loadHistory() {
    let list = [];
    if (IS_ELECTRON) {
      const r = await api.history();
      list = (r && r.history) || [];
    }
    state.history = list;
    const wrap = $('history-list');
    wrap.innerHTML = '';
    $('history-empty').hidden = list.length > 0;
    $('history-count').textContent = list.length ? ('共 ' + list.length + ' 条记录') : '';
    list.forEach(function (rec) {
      const missing = !!rec.missing;
      const item = document.createElement('div');
      item.className = 'history-item' + (missing ? ' is-missing' : '');
      item.innerHTML =
        (rec.thumb ? '<img class="history-thumb" alt="" src="' + esc(rec.thumb) + '">' : '<div class="history-thumb"></div>') +
        '<div class="history-body">' +
          '<div class="history-name" title="' + esc(rec.filename || '') + '">' + esc(rec.filename || '文件') + '</div>' +
          '<div class="history-meta"><span>' + fmtBytes(rec.size) + '</span><span>' + dateText(rec.at) + '</span><span>' + esc(rec.title || '') + '</span>' +
            (missing ? '<span class="missing-tag">文件已删除</span>' : '') +
          '</div>' +
        '</div>' +
        '<div class="history-actions-cell">' +
          // 旧版本记录可能没保存直链，那种就没有「重新下载」可点，不要摆一个点了没反应的按钮
          (missing
            ? (rec.url ? '<button type="button" class="btn ghost redl">重新下载</button>' : '')
            : '<button type="button" class="btn ghost open">打开</button>' +
              '<button type="button" class="btn ghost reveal">文件夹</button>') +
          '<button type="button" class="btn ghost danger del">移除</button>' +
        '</div>';
      // 文件被手动删掉 / 清了下载目录后，记录只剩一条死链；这里直接按原地址重下，
      // 落回原来的目录与原文件名（占用时自动加 (1)）
      if (missing && rec.url) {
        item.querySelector('.redl').addEventListener('click', async function () {
          const r = await api.downloadAdd({
            url: rec.url,
            filename: rec.filename || 'x-video.mp4',
            dir: rec.dir || '',
            tweetId: rec.tweetId,
            title: rec.title,
            thumb: rec.thumb,
            dedupe: true
          });
          if (!r || !r.ok) { toast((r && r.error) || '重新下载失败', 'bad'); return; }
          toast('已重新加入下载队列：' + (rec.filename || ''), 'ok');
          if (!r.duplicate) openQueue(true);
        });
      }
      if (!missing) {
        item.querySelector('.open').addEventListener('click', async function () {
          const r = await api.openFile(rec.path);
          if (r && r.ok === false) toast(r.error || '打开失败，文件可能已被移动或删除', 'warn');
        });
        item.querySelector('.reveal').addEventListener('click', function () { api.reveal(rec.path); });
      }
      item.querySelector('.del').addEventListener('click', async function () {
        await api.historyRemove(rec.id);
        loadHistory();
      });
      wrap.appendChild(item);
    });
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    document.querySelectorAll('.tab').forEach(function (tab) {
      tab.addEventListener('click', function () { showPage(tab.dataset.page); });
    });
    $('rail-home').addEventListener('click', function () { showPage('home'); });
    $('rail-queue').addEventListener('click', function () { openQueue(); });
    $('rail-history').addEventListener('click', function () { showPage('history'); });
    $('rail-settings').addEventListener('click', function () { showPage('settings'); });
    $('queue-close').addEventListener('click', function () { openQueue(false); });
    $('theme-toggle').addEventListener('click', function () {
      const next = document.body.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      state.settings.theme = next;
      applyTheme(next);
      saveSettings({ theme: next });
    });

    $('parse-btn').addEventListener('click', doParse);
    $('link-input').addEventListener('keydown', function (e) { if (e.key === 'Enter') doParse(); });
    $('paste-btn').addEventListener('click', async function () {
      try {
        const text = await navigator.clipboard.readText();
        if (text) { $('link-input').value = text.trim(); doParse(); }
        else toast('剪贴板为空', 'warn');
      } catch (e) { toast('无法读取剪贴板，请手动粘贴', 'warn'); }
    });
    $('download-all').addEventListener('click', downloadAllMedia);

    $('batch-parse').addEventListener('click', doBatchParse);
    $('batch-clear').addEventListener('click', function () { $('batch-input').value = ''; state.batch = []; renderBatch(); $('batch-hint').textContent = '一次最多解析 20 条，串行请求以降低风控概率。'; });
    $('batch-select-all').addEventListener('click', function () {
      const allOn = state.batch.every(function (b) { return b.selected || b.error; });
      state.batch.forEach(function (b) { if (!b.error) b.selected = !allOn; });
      renderBatch();
    });
    $('batch-download').addEventListener('click', downloadBatch);

    $('choose-dir').addEventListener('click', async function () {
      const r = await api.chooseDir();
      if (r && r.ok) { state.settings = r.settings; renderSettings(state.settings); toast('下载目录已更新', 'ok'); }
    });
    $('open-dir').addEventListener('click', function () { api.openDir(); });
    $('concurrency').addEventListener('change', function () { saveSettings({ concurrency: Number(this.value) }); });
    $('threads').addEventListener('change', function () { saveSettings({ threads: Number(this.value) }); });
    $('name-with-id').addEventListener('change', function () { saveSettings({ nameWithId: this.checked }); });
    $('proxy-mode').addEventListener('change', function () {
      saveSettings({ proxyMode: this.value });
      $('proxy-url-row').hidden = this.value !== 'custom';
    });
    $('proxy-url').addEventListener('change', function () { saveSettings({ proxyUrl: this.value.trim() }); });
    $('api-source').addEventListener('change', function () { saveSettings({ apiSource: this.value }); });
    $('theme-select').addEventListener('change', function () { saveSettings({ theme: this.value }); });

    $('queue-clear').addEventListener('click', function () {
      if (IS_ELECTRON) api.downloadClearDone().catch(function () { });
      Object.keys(state.tasks).forEach(function (id) {
        const st = state.tasks[id].status;
        if (['done', 'error', 'cancelled'].includes(st)) delete state.tasks[id];
      });
      renderQueue();
    });
    // 清空记录一次点掉就没有了，误触代价太大：先变成「再点一次确认」，3 秒内没再点就恢复
    $('history-clear').addEventListener('click', async function () {
      const btn = this;
      if (!btn.dataset.armed) {
        btn.dataset.armed = '1';
        btn.dataset.label = btn.textContent;
        btn.textContent = '再点一次确认清空';
        clearTimeout(btn._armTimer);
        btn._armTimer = setTimeout(function () {
          delete btn.dataset.armed;
          btn.textContent = btn.dataset.label || '清空记录';
        }, 3000);
        return;
      }
      clearTimeout(btn._armTimer);
      delete btn.dataset.armed;
      btn.textContent = btn.dataset.label || '清空记录';
      await api.historyClear();
      loadHistory();
      toast('下载记录已清空', 'ok');
    });

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      // 先收浮层，再退回主界面：设置/记录/批量页没有独立返回按钮，Esc 是唯一顺手出口
      if (!$('queue-panel').hidden) { openQueue(false); return; }
      if (state.activePage && state.activePage !== 'home') showPage('home');
    });

    if (IS_ELECTRON) api.onDownloadUpdate(handleUpdate);
  }

  async function boot() {
    await loadSettings();
    bind();
    renderQueue();
    $('version-text').textContent = 'X 视频下载器 v1.0.12';
    if (!IS_ELECTRON) {
      setHint('当前不是桌面端环境：解析与下载需要 Electron 客户端', 'bad');
      $('parse-btn').disabled = true;
    } else {
      const r = await api.downloadList();
      const list = (r && r.list) || [];
      list.forEach(function (t) { state.tasks[t.id] = t; });
      renderQueue();
      // 上次没下完的任务已经恢复成「已暂停」，得让用户知道能接着下，否则会以为任务丢了
      const restored = list.filter(function (t) { return t.restored; }).length;
      if (restored) {
        toast('已恢复 ' + restored + ' 个未完成任务，点「继续」可接着下', 'ok');
        openQueue(true);
      }
    }
  }

  boot();
})();
