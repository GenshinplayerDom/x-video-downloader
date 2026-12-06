'use strict';

/* ============================================================
 * 打包守卫（node scripts/build-guard.cjs before|after）
 *
 * 背景：在 Linux 上打 Windows 包要靠 wine。wine 被清掉时 electron-builder 不会报错，
 * 只会「成功」产出一个 230 KB 的空壳安装器 —— 之前真的发出去过一次。
 *   before：检查 wine 是否可用，缺了直接失败，别浪费一次打包。
 *   after ：核对产物体积与 asar 内容，空壳 / 缺模块的包一律拦下。
 * ============================================================ */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const MIN_BYTES = 40 * 1024 * 1024; // 正常安装包 ~100 MB，40 MB 已足够区分空壳

function before() {
  if (process.platform === 'win32') {
    console.log('打包守卫：Windows 本机打包，无需 wine。');
    return;
  }
  const probes = ['wine', 'wine64'];
  const missing = [];
  probes.forEach(function (bin) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'pipe' });
    } catch (e) {
      missing.push(bin);
    }
  });
  if (missing.length) {
    console.error('打包守卫：缺少 ' + missing.join(' / ') + '。');
    console.error('NSIS 阶段会静默退化成 230 KB 空壳安装包，已阻止本次打包。');
    console.error('请先安装 32 位 wine，例如：');
    console.error('  sudo dpkg --add-architecture i386 && sudo apt-get update');
    console.error('  sudo apt-get install -y wine wine64 wine32:i386');
    process.exit(1);
  }
  console.log('打包守卫：wine 可用，开始打包。');
}

function after() {
  if (!fs.existsSync(DIST)) {
    console.error('打包守卫：dist 目录不存在，打包没有真正执行。');
    process.exit(1);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const setup = 'XDownloader-Setup-' + pkg.version + '-x64.exe';
  const portable = 'XDownloader-' + pkg.version + '-x64-portable.exe';
  let bad = false;
  [setup, portable].forEach(function (name) {
    const p = path.join(DIST, name);
    if (!fs.existsSync(p)) {
      console.error('打包守卫：缺少产物 ' + name);
      bad = true;
      return;
    }
    const size = fs.statSync(p).size;
    if (size < MIN_BYTES) {
      console.error('打包守卫：' + name + ' 只有 ' + Math.round(size / 1024) + ' KB，像是空壳包（正常应 >40 MB）');
      bad = true;
      return;
    }
    console.log('打包守卫：' + name + ' ' + (size / 1048576).toFixed(1) + ' MB');
  });

  // asar 头布局：u32@0=4, u32@4=头部 pickle 长度, u32@8=头部载荷长度,
  // u32@12=JSON 字符串长度, JSON 从第 16 字节开始。
  // 路径在 JSON 里是嵌套的（lib → files → core.js），不能直接按字符串搜 "lib/core.js"。
  const asar = path.join(DIST, 'win-unpacked', 'resources', 'app.asar');
  if (!fs.existsSync(asar)) {
    console.error('打包守卫：缺少 win-unpacked/resources/app.asar');
    bad = true;
  } else {
    let tree = null;
    try {
      const buf = fs.readFileSync(asar);
      const jsonSize = buf.readUInt32LE(12);
      if (jsonSize > 0 && 16 + jsonSize <= buf.length) {
        tree = JSON.parse(buf.subarray(16, 16 + jsonSize).toString('utf8'));
      }
    } catch (e) {
      tree = null;
    }
    if (!tree) {
      console.error('打包守卫：app.asar 头解析失败');
      bad = true;
    } else {
      ['main.js', 'preload.js', 'app.js', 'index.html', 'lib/core.js', 'lib/naming.js'].forEach(function (rel) {
        let node = tree;
        for (const seg of rel.split('/')) {
          node = node && node.files ? node.files[seg] : null;
        }
        if (!node) {
          console.error('打包守卫：app.asar 里没有 ' + rel + '（装好的应用会启动即闪退）');
          bad = true;
        }
      });
    }
  }

  if (bad) process.exit(1);
  console.log('打包守卫：产物完整，可以发布。');
}

const mode = process.argv[2];
if (mode === 'before') before();
else if (mode === 'after') after();
else {
  console.error('用法：node scripts/build-guard.cjs before|after');
  process.exit(2);
}