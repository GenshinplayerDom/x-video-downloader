# X 视频下载器

一个独立的 Windows 桌面客户端，用来保存 X（Twitter）推文里的视频、动图与图片。粘贴推文链接即可解析，选好画质后加入下载队列；支持分片多线程加速、批量粘贴、暂停/续传与下载记录。

> 与「哔哩下载器」完全独立：不同目录、不同仓库、不同安装包，二者可同时安装。

![首页解析结果](artifacts/01-home-result.png)

## 功能

- **链接解析**：支持 `x.com/<user>/status/<id>`、`twitter.com/...`、`i/web/status/<id>` 以及纯数字推文 ID；一条推文内的多个视频、图片会一起列出来。
- **画质可选**：自动读取每个视频的多种分辨率，默认选最高画质，并显示预估体积；竖屏视频按短边标注（例如 720×1280 记为 720p）。
- **分片下载**：文件超过 6 MB 自动按 Range 切片、多线程并发拉取后合并；服务器不支持分段时自动退回单连接。
- **队列管理**：并发上限可调，支持暂停 / 继续 / 取消、打开文件、定位所在文件夹，任务状态实时刷新。
- **批量模式**：一次粘贴最多 20 条链接，串行解析降低风控概率，可勾选后一键全部下载。
- **图片原图**：推文配图按原始分辨率保存。
- **下载记录**：保留最近 200 条，可打开、定位、单条移除或清空。
- **代理设置**：跟随系统 / 直连 / 自定义 HTTP(S) 或 SOCKS5，国内使用需自备代理。
- **深浅双主题**：深色为默认，浅色一键切换。

## 安装

到 [Releases](../../releases) 下载最新版本：

| 文件 | 说明 |
| --- | --- |
| [XDownloader-Setup-1.0.1-x64.exe](https://github.com/GenshinplayerDom/x-video-downloader/releases/download/v1.0.1/XDownloader-Setup-1.0.1-x64.exe) | 安装版，创建开始菜单与桌面快捷方式 |
| [XDownloader-1.0.1-x64-portable.exe](https://github.com/GenshinplayerDom/x-video-downloader/releases/download/v1.0.1/XDownloader-1.0.1-x64-portable.exe) | 便携版，双击即用，不写注册表 |

系统要求：Windows 10 / 11（64 位）。完整发布页见 [v1.0.1](https://github.com/GenshinplayerDom/x-video-downloader/releases/tag/v1.0.1)。

## 使用

1. 在 X 上复制推文链接（点推文右上角「分享 → 复制链接」）。
2. 粘贴到输入框，点「解析」。
3. 在媒体列表里选画质，点「下载」；也可以点「全部下载」一次性加入队列。
4. 右上角队列抽屉查看进度，完成后可直接打开文件。

> 只能解析公开推文，不需要登录；受保护账号或已删除的推文无法获取。

## 解析源说明

客户端默认「自动」：先请求 fxtwitter 公共接口，失败后退回官方 syndication 接口，最后尝试 vxtwitter。三个源都只读取公开数据，不含账号信息。

## 本地开发

```bash
npm install
npm start          # 启动应用
npm test           # 纯逻辑单测（链接解析 / 画质归一 / 体积估算）
npm run check     # 语法、文件清单、版本号一致性
npm run smoke     # 端到端冒烟（本地 mock，无需真实网络）
npm run dist:win  # 打包 Windows 安装包与便携版
```

端到端冒烟会在临时目录启动一个本地 mock 服务，模拟解析接口与视频 CDN，校验分片下载的字节一致性、取消清理、批量下载与设置页，截图输出在 `artifacts/`。

## 已知限制

- 不解析 m3u8（HLS）流，只保存 mp4 直链；目前 X 的公开视频都提供 mp4。
- GIF 以无声 mp4 保存，与 X 网页端行为一致。
- 长推文（Note Tweet）只保留接口返回的正文，不做全文展开。
- 不保存字幕、不合并音轨（X 的 mp4 本身已含音轨）。
- 需要能访问解析源与视频 CDN 的网络环境，国内请先在设置里配置代理。

## 版本历史

### 1.0.1（2026-12-06）

发布页：[v1.0.1](https://github.com/GenshinplayerDom/x-video-downloader/releases/tag/v1.0.1)

- 断线自动重试：分片 / 单连接下载遇连接中断、超时、5xx 时指数退避重试 3 次，并从已接收字节续拉（此前一次抖动即整任务失败）
- 图片原图：官方 syndication 源的图片地址补 `?name=orig`，不再落中等尺寸
- 任务失败或取消后释放文件名预留，重新下载不再出现 ` (1)` 后缀
- 取消下载不再于写流未关闭时删临时目录，避免 Windows 上 EBUSY 残留
- 退出应用时中断所有任务并清理 `.xvd-tmp-*` 半成品目录

### 1.0.0（2026-12-04）

首个公开版本，发布页：[v1.0.0](https://github.com/GenshinplayerDom/x-video-downloader/releases/tag/v1.0.0)

- 链接解析：支持 `x.com` / `twitter.com` / `i/web/status` 与纯推文 ID，一条推文多视频多图一起列出
- 画质选择：多分辨率可选并显示预估体积，竖屏按短边标注
- 分片下载：超过 6 MB 自动 Range 切片多线程并发，服务器不支持时退回单连接
- 队列控制：并发上限可调，暂停 / 继续 / 取消、打开文件、定位目录
- 批量模式：一次最多 20 条链接串行解析
- 下载记录（最近 200 条）、代理三档（跟随系统 / 直连 / 自定义）、深浅双主题
- 修复：跨域 Referer 触发 `ERR_BLOCKED_BY_CLIENT`、并发任务抢同名文件、竖屏画质标签误标 1280p、主题连点被旧响应覆盖
