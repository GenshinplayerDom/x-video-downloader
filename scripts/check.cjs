'use strict';

/* 静态检查：文件齐全、主进程 / 渲染脚本语法正确、版本号一致 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const required = ['main.js', 'preload.js', 'app.js', 'index.html', 'styles.css', 'lib/core.js', 'lib/naming.js', 'package.json'];
const missing = required.filter(function (f) { return !fs.existsSync(path.join(ROOT, f)); });
if (missing.length) {
  console.error('缺少文件：' + missing.join(', '));
  process.exit(1);
}

['main.js', 'preload.js', 'app.js', 'lib/core.js', 'lib/naming.js'].forEach(function (f) {
  execFileSync(process.execPath, ['--check', path.join(ROOT, f)], { stdio: 'inherit' });
});

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
if (pkg.main !== 'main.js') {
  console.error('package.json main 应为 main.js');
  process.exit(1);
}
const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const versionInApp = /v(\d+\.\d+\.\d+)/.exec(appJs);
if (versionInApp && versionInApp[1] !== pkg.version) {
  console.error('app.js 版本 ' + versionInApp[1] + ' 与 package.json ' + pkg.version + ' 不一致');
  process.exit(1);
}
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
['app.js', 'styles.css'].forEach(function (f) {
  if (!html.includes(f)) { console.error('index.html 未引用 ' + f); process.exit(1); }
});
// 打包清单必须覆盖所有本地 require，否则装好的应用会因缺模块直接闪退
(function checkBuildFiles() {
  const files = (pkg.build && pkg.build.files) || [];
  const roots = files.filter(function (f) { return !/[.*?]/.test(f); });
  const globbed = files.filter(function (f) { return /\*/.test(f); }).map(function (f) { return f.split('/')[0].split('*')[0]; });
  const entries = ['main.js', 'preload.js'];
  const localDeps = new Set();
  entries.forEach(function (f) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const re = /require\((['"])(\.\.?\/[^'"]+)\1\)/g;
    let m;
    while ((m = re.exec(src))) localDeps.add(m[2].replace(/^\.\//, '').replace(/^\.\.\//, ''));
  });
  const uncovered = [];
  localDeps.forEach(function (dep) {
    const rel = dep.replace(/^lib\//, 'lib/');
    const covered = files.some(function (f) {
      if (/\.\*\*|\*/.test(f)) return rel.startsWith(f.split('/')[0]);
    }) || files.includes(rel) || files.includes(rel + '.js');
    if (!covered) uncovered.push(rel);
  });
  if (uncovered.length) {
    console.error('打包清单缺少本地依赖：' + uncovered.join(', ') + '（请加入 build.files）');
    process.exit(1);
  }
})();
console.log('Syntax, file list and version checks passed.');
