# 交接说明（X 视频下载器）

本目录是一个**独立项目**，与 `../bilibili-downloader` 无任何代码或产物耦合：不同仓库、不同 appId（`com.dom.xvideodownloader`）、不同安装包，两者可同时安装。

从本文件开始接手即可，不需要回看旧的对话记录。

## 当前状态

| 项 | 状态 |
| --- | --- |
| 版本 | 1.0.12 |
| 单测 `npm test` | 21/21 通过 |
| 静态检查 `npm run check` | 通过（含打包清单依赖覆盖校验） |
| 端到端 `npm run smoke` | 通过（本地 mock，含「分片中途断线 → 自动重试」「CDN 忽略 Range → 拒绝并报错」「单连接断线 → 续传」「忽略 Range 断线 → 自动清空重下」「暂停 → 继续 → 字节一致」「记录文件被删 → 标记缺失 → 重新下载」「外链交系统浏览器、不新开窗口」「已取消任务从队列移除」「批量入队后清空勾选」「设置写入收敛」「清空记录二次确认」「慢探测暂停让位」用例） |
| Windows 打包 `npm run dist:win` | 通过，产出安装版与便携版；已内置 `scripts/build-guard.cjs`：缺 wine 直接拦下，产出空壳包 / asar 缺模块时报错 |
| GitHub 仓库 / Release | <https://github.com/GenshinplayerDom/x-video-downloader/releases/tag/v1.0.12> |

产物：`dist/XDownloader-Setup-1.0.12-x64.exe`、`dist/XDownloader-1.0.12-x64-portable.exe`。

## 目录结构

- `main.js`：主进程。设置与历史持久化、代理（跟随系统 / 直连 / 自定义）、解析调度、下载队列（probe → 分片 / 单连接 → 合并 → 落盘 → 记历史）。
- `preload.js`：`contextBridge` 暴露 `window.xvd`。
- `index.html` / `styles.css` / `app.js`：渲染进程，深色为默认，浅色可切换。
- `lib/core.js`：纯逻辑（链接解析、画质归一、文件名清洗、体积估算、记录 ID），被单测直接引用。
- `lib/naming.js`：文件名分配（同名递增、预留集合、500 个用满后时间戳兜底），被单测直接引用。
- `tests/core.test.cjs`：21 个用例（含 Range 响应校验、emoji 安全截断、图片扩展名推断）。
- `scripts/check.cjs`：语法、文件清单、版本号一致性、**打包清单是否覆盖所有本地 require**。
- `scripts/build-guard.cjs`：打包前后守卫（wine 是否可用、产物体积、asar 内是否含主进程与 lib 模块）。
- `scripts/smoke.cjs`：本地 mock 服务同时充当解析 API 与视频 CDN。
- `icon.ico` / `icon.png`：应用图标（脚本绘制，非位图素材）。

## 关键实现约定

- 解析源按 `apiSource` 依次尝试：fxtwitter → 官方 syndication → vxtwitter，可用环境变量 `XVD_API_FX` / `XVD_API_SYND` / `XVD_API_VX` 覆盖（冒烟测试即靠这个指向本地 mock）。
- 分片策略：探测到总长 > 6 MB 且线程数 > 1 时按 Range 切片并发拉取，否则单连接；暂停/取消用 `AbortController`。
- 文件名格式：`@用户名 - 正文片段 [pN] [推文ID].mp4`；重名自动 `(1)(2)`，并有一份**已分配未落盘**的路径保留表，防止并发任务抢到同名。
- 下载请求**不要**带 `referer: https://x.com/`：Chromium 会把跨域 Referer 判为非法并直接 `ERR_BLOCKED_BY_CLIENT`，这是 1.0.0 修掉的坑。
- 分片下载有 3 次重试（400ms→800ms 退避），重试从 `part.got` 续拉；`chunkOnce` / `singleOnce` 才是一次请求的边界，别把重试写进它们内部。
- 下载记录里带 `dir` 字段（1.0.9 起）：记录页的「重新下载」靠它把文件放回原目录，缺字段时退回设置里的下载目录。
- 探测请求（`probeOnce`）必须挂进 `this.controllers` 并用自己的 AbortController + 定时器，不能用独立 `withTimeout`：否则暂停 / 取消 / 退出时 `abortAll` 碰不到它，任务会占着并发名额等到超时。
- `emit()` 推送里必须带 `restored` 字段：主进程改状态后界面靠它同步，漏了会让旧标记永远消不掉。
- 设置下拉的 option 取值必须覆盖 `normalizeSettings` 允许的完整区间（并发、线程都是 1–8），否则写进去的值在界面上显示成空白。
- 设置一律经 `core.normalizeSettings(base, patch)` 收敛（并发 1–8、线程 1–8、枚举值白名单、代理地址格式）；不要再用裸 `Object.assign` 合 settings，否则手改的 `settings.json` 会直接把并发数放大。
- 窗口外链：主进程用 `setWindowOpenHandler` 把 http(s) 交给 `shell.openExternal` 并 `deny`，同时拦 `will-navigate`；渲染层可以直接 `window.open`，不会在应用内多开裸窗口。
- 队列卡片的「移除」走 `xvd:dl-remove`（只允许非活跃任务），主进程删表 + `saveQueueNow()`；只在渲染层 delete 会被下一次全量推送覆盖回来。
- 任务结束必须 `releasePath(this.path)`，否则失败一次后同名下载会带 ` (1)` 后缀。
- 文件名分配统一走 `lib/naming.js` 的 `uniquePath`：占满 500 个同名时用时间戳兜底，**不能**回落成已存在的路径（会覆盖用户文件）。
- 历史记录 ID 用 `core.makeRecordId()`，不要再用任务序号（重启会重号，删一条连带删多条）。
- 取消时不立即删临时目录：等 `start()` 收尾（`start()` 的 catch 分支）再删，Windows 上写流未关闭时删目录会 EBUSY。
- 分片响应必须校验 `206` + `Content-Range` 起点（`core.isRangeResponseOk`）：CDN 忽略 Range 回 200 时若照收，会把整份内容写进单个分片、合并出体积翻倍的坏文件。
- 是否分片由 `core.decideChunked(total, threads, ranges)` 决定；探测回 200（没理会 Range）必须按不支持处理，分片请求被回 200 时一个字节都没下成要自动降级单连接，别直接判任务失败。
- 单连接续传要看 `core.resumePlan(status, contentRange, offset)`：服务端回 206 但起点不是本次请求的 offset（有的 CDN 永远从 0 回），只能清空重下，否则整份内容会被追加到文件中间。
- 总量未知时用 `core.totalFromHeaders()` 从 Content-Range / Content-Length 补出来，单连接的进度、超额写入保护、完整性判断都依赖它。
- 未完成任务持久化在 `queue.json`（只写 queued / downloading / paused）。恢复时一律置为 paused，分片进度以磁盘临时文件真实大小为准，不能用记录里的 got。
- 退出（`before-quit`）只 abort 不删 `.xvd-tmp-*`，并把 `quitting` 置真，让被中断的任务按「暂停」收尾；`pump()` 在 quitting 时不再拉起新任务。
- `sweepStaleTemp` 必须跳过仍在队列里的断点目录，否则「关掉应用再打开」就接不上。
- 重复入队去重只在调用方传 `dedupe: true` 时生效（单条下载按钮 / 全部下载），且要 url + dir + filename 三者相同；批量下载不能去重，两条推文可能引用同一媒体但期望两份文件。
- 单连接收尾必须按磁盘文件大小核对 `total`，不能只信 `received` 内存计数。
- 拒绝一个响应时用 `dropResponse(ctrl, res)` 直接 abort，**不要** `await res.body.cancel()`：服务端还在推大数据时它会一直挂着，任务永远停在「下载中」。
- 只处理公开推文，无登录态；不解析 m3u8；GIF 存为无声 mp4；Note Tweet 不展开全文。

## 已知限制

- 本机网络只通 `api.fxtwitter.com`，`x.com` / `api.x.com` / `cdn.syndication.twimg.com` 均不可达，真实联调需用户自备代理；因此端到端验证全部基于本地 mock。
- 未找到任何真实带视频的推文 ID 可用于手工回归，媒体字段结构按 fxtwitter 公开 schema 推断 + 自制 fixture。
- 跨平台打包时若 `wine` 缺失，NSIS 安装器阶段会失败并只留 230 KB 空壳，需要 `wine` + `wine32`。

## 待办

1. ~~建 GitHub 仓库并发布 1.0.0~~ 已完成（仓库 `GenshinplayerDom/x-video-downloader`，Release `v1.0.0`）。
2. ~~回填 README 下载链接与版本历史~~ 已完成。
3. 若要做登录态解析受保护推文，需要引入 cookie 导入，当前架构未预留。

## 常用命令

```bash
npm install
npm start          # 启动
npm test           # 纯逻辑单测
npm run check      # 静态检查
npm run smoke      # 端到端（本地 mock）
npm run dist:win   # 打 Windows 安装版 + 便携版
```