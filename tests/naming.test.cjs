'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { uniquePath } = require('../lib/naming');
const core = require('../lib/core');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'xvd-name-')); }

test('uniquePath 优先用原名，冲突时递增序号，预留中的名字也算占用', function () {
  const dir = tmpDir();
  try {
    const reserved = new Set();
    const exists = function (p) { return fs.existsSync(p); };
    const first = uniquePath(dir, 'a.mp4', reserved, exists);
    assert.equal(first, path.join(dir, 'a.mp4'));
    fs.writeFileSync(first, 'x');
    const second = uniquePath(dir, 'a.mp4', reserved, exists);
    assert.equal(second, path.join(dir, 'a (1).mp4'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同名占满 500 个后改用时间戳兜底，不会退回到已存在的文件名', function () {
  const dir = tmpDir();
  try {
    const reserved = new Set();
    const allExists = function () { return true; };
    const picked = uniquePath(dir, 'b.mp4', reserved, allExists);
    assert.notEqual(picked, path.join(dir, 'b.mp4'), '不能返回已被占用的原名');
    assert.match(path.basename(picked), /^b \([0-9a-z-]+\)\.mp4$/, '应带时间戳后缀');
    assert.ok(reserved.has(picked), '兜底名字也要进入预留集合');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('makeRecordId 生成互不相同的记录 ID', function () {
  const ids = new Set();
  for (let i = 0; i < 500; i += 1) ids.add(core.makeRecordId(1700000000000, i / 500));
  assert.equal(ids.size, 500, '同一毫秒内的记录也不能重号');
  assert.match(core.makeRecordId(), /^[0-9a-z]+-[0-9a-z]+$/);
});