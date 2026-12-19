# 慢听 ManTing · Web 版

把 Android 版「慢听 ManTing」播放器搬到浏览器：26 款音效、歌单、滚动歌词、划屏切歌、本地文件与在线音源全部可用。纯前端 + Cloudflare Pages（含一个同源代理 Function），不需要服务器。

线上地址：<https://mt.888706.xyz>

---

## 它有什么

**26 款音效**（与 Android 端 `dsp/Presets.kt` 同源导出，参数逐项对齐）

- 精选 8：智能音效、汽水空间、汽水·深度、360 环绕、超重低音、清澈人声、3D 音效、HiFi 现场
- 风格 9：动感电音、摇滚现场、prado、prado·厚声、prado·甜声、复古、民谣、影院、夜间
- 车机 9：法拉利、劳斯莱斯、兰博基尼、保时捷、奔驰、迈巴赫、宾利、宝马 M、特斯拉

**离线缓存**：听过的歌整首存进浏览器，重听不再走网络

- 播放超过 **30 秒**才落盘，避免试听一下白占空间
- 存的是音频字节（Blob），不是链接——网易直链 20 分钟就过期
- 命中缓存时直接以 `blob:` 播放，音频网络请求为 0，音效链路照常接管
- LRU 淘汰，默认上限 1.5GB，设置里可切 512MB / 1.5GB / 3GB
- 以 `Cache Storage` 为唯一真相，`localStorage` 只记标题、大小和访问时间；索引丢了能自动从存储恢复，不会出现「数据在、却永不命中」

音效链路不再用 Web Audio 节点「拼近似」，而是**把 Android 的 Kotlin `DspEngine` 逐样本移植进 AudioWorklet**，浏览器里跑的是同一套浮点算法（44.1/48kHz 均可用，默认锁 48kHz 与 Android 一致）：

10 段参量 EQ（31Hz–16kHz, Q=1.41）→ 低频搁架 + 谐波激励 → 清澈人声（presence/mud/air + 中置人声聚焦压缩 + de-esser 齿音抑制）→ 暖度软饱和 → M/S 宽度 + 3D 环绕（对侧延时 + 早期反射）→ 分块 FFT 卷积混响（BLOCK=1024 / FFT=2048，IR 程序合成，含 Freeverb 式随机数复刻）→ 动态等响补偿 → 三频 LR4 分频压缩（180Hz / 4kHz）→ 输出增益 → 软限幅（0.82→0.99）。

移植正确性用 Kotlin 与 JS 对同一段确定性测试信号**逐样本对拍**验收，最大误差 -75dB（不可闻）：

| 模块 | 最大误差 |
| --- | --- |
| flat（直通） | 0 |
| EQ | 5.96e-8 |
| 低频激励 | 1.19e-7 |
| 人声聚焦 | 1.05e-5 |
| 声场宽度 | 4.4e-6 |
| 3D 环绕 | 1.52e-6 |
| 卷积混响 | 3.73e-6 |
| 等响补偿 | 1.44e-5 |
| 三频压缩 | 1.79e-7 |
| 暖度/增益 | 5.96e-8 |
| 组合（汽水 / 兰博基尼） | 8.52e-5 / 1.79e-4 |

混响 IR 在主线程空闲时预合成后传入 worklet，避免音频线程首次生成时停顿；AudioWorklet 不可用时自动回退到原来的节点链。
源码：`js/dsp-core.js`（算法本体）、`js/dsp-processor.js`（AudioWorklet 胶水）。

滑块可以直接改 EQ（10 段）和进阶参数（低频、人声清晰、声场宽度、环绕、混响量、空间大小、动态压缩、等响补偿、暖度、增益），改动即时可听。

**首页歌单**

- 排行榜：飙升榜、新歌榜、原创榜、热歌榜、古典榜、电音榜、说唱榜等 12 个官方榜单，点开就是完整曲目列表
- 风格电台：华语、欧美、民谣、电子、摇滚、古风、轻音乐、说唱、爵士、ACG 十类热门歌单，每类取 2 张
- 卡片显示封面、歌单名、曲目数与更新时间，30 分钟本地缓存，可手动刷新
- 歌单页支持「播放全部」，曲目直接进队列

**音乐库**

- 选文件 / 选文件夹导入本地音乐，落 IndexedDB，刷新不丢
- 直链添加（http/https 音频，支持直播流）
- 收藏、最近播放、自建歌单
- 歌曲菜单：立即播放 / 收藏 / 下一首播放 / 加入歌单 / 移除 / 粘贴歌词

**歌词**

五级来源：手动粘贴 → 本地同名 `.lrc` → 网易云歌词接口 → 按歌名兜底 → LRCLIB。支持逐行滚动、当前行高亮、整体偏移 ±、重试、粘贴导入。

**播放页**

封面 / 歌词切换、进度拖动、随机、单曲循环、上一首下一首、MediaSession（锁屏与耳机按键）、左右划屏切歌、下滑收起。

---

## 音源

| 音源 | 搜索 | 播放 | 说明 |
|---|---|---|---|
| 网易云音乐（默认） | 网易云 | **FLAC 无损 / 320k 优先** | 搜索、榜单、歌词用网易元数据；播放地址走「音质优先」链路（见下） |
| iTunes 试听 | iTunes | 30 秒试听 | 苹果公开接口，额度有限会限流 |
| Audius | Audius | 完整曲目 | 去中心化平台，欧美电子居多 |
| ccMixter | ccMixter | 完整曲目 | CC 授权音乐 |
| 网络电台 | Radio Browser | 直播流 | 全球电台 |
| 洛雪 JS 脚本 | 内置多平台适配 | 脚本 `musicUrl` | 兼容洛雪自定义源，在「音源 → 导入」粘贴脚本 |
| JSON 模板 | 自定义接口 | 自定义接口 | 见下方模板格式 |

### 音质优先取流链路

```
聚合网关按网易 id 取 FLAC（br=999）
   └─ 失败/限流 ─→ 酷狗同曲 FLAC/320k（要求同名 + 同歌手，避免放成 DJ 版）
        └─ 失败 ─→ 网易直链（128k，最容易拿到）
             └─ 失败 ─→ 酷狗 128k
```

- 播放器顶部会显示实际拿到的音质：**FLAC 无损 / 320K / 128K**，不是参数标的，是 `文件大小 ÷ 时长` 实测出来的码率。
- 网易官方接口从 Cloudflare 出口请求会被判成未登录，只回 128k 甚至 30 秒版权提示音；因此高码走公共聚合网关，音频流仍经本站同源代理（支持 Range，可拖动）。
- 网关有频率限制（约 1 请求/秒）。连续快速切歌会触发 429，此时自动熔断 30~150 秒并降级到 128k 播放，标签会如实显示，恢复后自动回到无损。
- 一首无损大概 30~100MB，手机流量下建议按需使用。

第三方接口都有跨域限制，必须经代理访问；页面部署在 Pages 上时默认走同源 `/api/proxy`，无需任何配置。

### JSON 模板格式

```json
{
  "name": "我的音源",
  "template": {
    "search": {
      "url": "https://api.example.com/search?kw={keyword}",
      "list": "data.songs",
      "id": "id", "title": "name", "artist": "singer",
      "album": "album", "duration": "duration", "cover": "pic",
      "durationUnit": "s"
    },
    "url": { "url": "https://api.example.com/url?id={id}", "path": "data.url" },
    "lyric": { "url": "https://api.example.com/lrc?id={id}" }
  }
}
```

---

## 离线缓存

听过的歌会在播放满 30 秒后自动缓存到本机（`Cache Storage`，库名 `mt-audio-v1`）。

| 项目 | 说明 |
| --- | --- |
| 缓存 key | `https://mt-cache.local/a/<平台>~<歌曲id>~<音质>` |
| 索引 | `localStorage['mt.cache.idx']`，只存标题/歌手/大小/上次播放时间 |
| 上限 | `localStorage['mt.cache.limit']`，默认 1.5GB，档位 512MB / 1.5GB / 3GB |
| 单首上限 | 260MB（超过不缓存，一般只有极端无损会长到这么大） |
| 淘汰 | 按「上次访问时间」LRU，写入前先腾空间 |
| 命中 | 播放前先查缓存，命中则 `URL.createObjectURL(blob)` 直接播，不发音频请求 |

几个容易踩的点：

- **缓存按域名隔离**。`mt.888706.xyz` 和 `manting.pages.dev` 是两个源，各存一份；建议固定用一个域名，不然会出现「在这个域名缓存了、换域名又没缓存」。
- **无痕模式或存储配额不足时缓存会被浏览器清掉**，这是浏览器行为，App 侧只能优雅降级（下次播放重新走网络）。设置面板会显示当前可用空间。
- 换音质会另存一条（key 带音质），命中时优先挑体积最大的那条，所以缓存过 FLAC 就不会再播 128k。
- 清理缓存只删带缓存记录的 key，不影响本地导入的音乐（那些存在 IndexedDB 里）。

---

## 域名

- 正式域名：`mt.888706.xyz`（CNAME → `manting.pages.dev`）
- 备用域名：`manting.pages.dev`

## 部署

```bash
# 首页 + 静态资源
npx wrangler pages deploy . --project-name manting --branch main

# 可选：把代理单独跑成 Worker（不想用 Pages Functions 时）
cd worker && npx wrangler deploy
```

`functions/api/proxy.js` 是 Pages Functions，路径 `/api/proxy?url=<encodeURIComponent(目标)>`：

- 只转发白名单域名（音乐平台、歌词库、`music.888706.xyz` 等）
- 透传 `Range`，音频可以拖动进度
- 返回 `Access-Control-Allow-Origin: *`，因此 Web Audio 能拿到干净信号

要放开更多域名，改 `functions/api/proxy.js` 里的 `ALLOWED_HOSTS` 再部署。

---

## 目录

```
index.html            单页外壳
css/app.css           深色主题、移动优先
js/presets.js         26 款音效参数（由 Android Presets.kt 导出）
js/audio.js           音效引擎（AudioWorklet 优先，节点链回退）
js/dsp-core.js        Kotlin DspEngine 的逐样本移植
js/dsp-processor.js   AudioWorklet 胶水（registerProcessor('mt-dsp')）
js/sources.js         音源引擎（内置接口 / 洛雪适配 / JSON 模板 / 脚本运行时）
js/lx-worker.js       洛雪脚本运行时（Web Worker，含 lx 对象与工具函数）
js/lrc.js             LRC 解析
js/store.js           本地存储（library / 收藏 / 最近 / 歌单 / 音源 / 设置 / 歌词缓存）
js/app.js             界面与播放控制
functions/api/proxy.js  同源代理（Pages Functions）
worker/               独立 Worker 版代理（可选）
```

## 已知限制

- 在线音频受上游限流影响，短时间连续切歌可能拿到 403，等几秒会恢复（代码里带重试）
- 部分曲目只有翻唱 / DJ 版本可播，原版受版权限制拿不到地址
- 浏览器不允许直接扫描整块磁盘，本地歌曲需要手动选文件或选文件夹
- 音效依赖 Web Audio，Safari 需要先点一次播放才能建立音频上下文
- 曲目版权归各平台，本项目只做播放器与接口适配，不存储音频

## 与 Android 版的关系

音效参数、歌词解析、歌单结构、划屏手势都从 Android 版移植，两端参数同源（`js/presets.js` 由 `dsp/Presets.kt` 机械导出）。Android 端仓库：<https://github.com/v2ray888/manting-player>