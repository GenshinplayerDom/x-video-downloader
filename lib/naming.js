'use strict';

/* 文件名分配：并发任务不能抢到同一个名字，也不能在极端情况下覆盖已有文件 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * 在 dir 下为 filename 找一个未占用的路径。
 * @param {string} dir 目标目录
 * @param {string} filename 期望文件名
 * @param {Set<string>} reserved 「已分配但尚未落盘」的路径集合
 * @param {(p: string) => boolean} [exists] 存在性判断（测试注入）
 */
function uniquePath(dir, filename, reserved, exists) {
  const has = typeof exists === 'function' ? exists : function (p) { return fs.existsSync(p); };
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  for (let i = 0; i < 500; i += 1) {
    const candidate = path.join(dir, i ? stem + ' (' + i + ')' + ext : filename);
    if (!has(candidate) && !reserved.has(candidate)) { reserved.add(candidate); return candidate; }
  }
  // 500 个同名全部用满：用时间戳兜底。
  // 这里绝不能直接返回第 500 个候选——那个文件是存在的，后续写入会把它覆盖掉。
  const stamp = Date.now().toString(36);
  let candidate = path.join(dir, stem + ' (' + stamp + ')' + ext);
  let n = 1;
  while ((has(candidate) || reserved.has(candidate)) && n < 1000) {
    candidate = path.join(dir, stem + ' (' + stamp + '-' + n + ')' + ext);
    n += 1;
  }
  reserved.add(candidate);
  return candidate;
}

module.exports = { uniquePath };