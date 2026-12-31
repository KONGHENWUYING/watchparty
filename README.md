# 一起看 · WatchParty

在线同步看电影 + 实时聊天。一个**零依赖**的 Python 服务端（只用标准库，手写 WebSocket）+ 一个纯前端页面。
一个人播放/暂停/拖动进度，房间里所有人跟着动；聊天、表情弹幕、正在输入提示、房主控制模式。

```
watchparty/
├── server.py                 服务端（静态文件 + WebSocket 房间 + Range 视频流）
├── Dockerfile
├── render.yaml               Render 一键部署
└── static/
    ├── index.html
    ├── style.css
    ├── app.js
    ├── icon.svg / manifest.webmanifest   （可加到桌面，像 App 一样用）
    └── media/demo1.mp4, demo2.mp4        内置演示片（ffmpeg 生成，离线可用）
```

## 功能

- **房间号进入**：4 位房间号，链接 `/ ?room=XXXX` 一传即进；最多几十人同时在线（纯内存房间，空房间 6 小时后自动回收）
- **同步播放**：播放 / 暂停 / 跳转 / 倍速 全员跟随。服务端保存「权威时间轴」`time + (now - ts) × rate`，客户端每秒比对：
  - 偏差 > 0.30s → 微调 `playbackRate`（±10%）悄悄追平
  - 偏差 > 1.6s → 直接硬对齐
  - 自动播放被浏览器拦截时显示「点击开始播放」大按钮
- **实时聊天**：文字（链接自动转可点）、emoji 表情面板、正在输入提示、未读角标、系统消息（进/退/换片）
- **表情弹幕**：❤️😂😱😭🔥👏🍿🤔 飘过大屏，带发送者名字
- **片源**：
  - **MediaHub 片库**：弹窗默认就是片库——填上 MediaHub/Emby 地址（默认 `https://mediahub-sg-9jyy.onrender.com`，可用环境变量 `MEDIAHUB_BASE` 改），列出全部分类（最新资源 / 1080p·手机可播 / 4K / 椰子4K …）→ 海报墙 → 点海报即播；支持搜索、加载更多、剧集（Series）按集选择；可播不了的条目（上游 NoMediaError）会 toast 提示换一部
  - 任意 `mp4 / webm` 直链（含 Emby / MediaHub 的 `/Videos/xxx/stream` 直链）
  - `m3u8`（HLS，自动按需加载 hls.js，Safari 走原生）
  - 内置两部演示片（`media/demo1.mp4`、`media/demo2.mp4`），不联网也能试
  - **本地文件同看**：文件不上传，只在本机播放；大家各自选同一部片子，进度/暂停仍然同步
- **房主控制**：房主可切换「人人可控 / 仅房主可控」；房主退出自动移交给最早加入的人
- **空房间快捷入口**：一进房就能看到「片库热门」海报横排（拉的是 MediaHub 的 1080p·手机可播，取前 10 部），点海报直接开播；点「打开完整片库」再去搜索 / 换分类 / 看剧集
- **本地模式（无服务器兜底）**：没有后端时（比如 Minis 内置预览），同一浏览器的多个标签页用 `BroadcastChannel` 互联，同样能试同步、聊天；部署服务器后自动走 WebSocket 跨设备

## 启动

### 本机 / 局域网（最快）

```bash
python3 server.py --port 8800
# 自己：http://127.0.0.1:8800
# 同一 Wi-Fi 的朋友：http://<你的局域网 IP>:8800
```

依赖：只有 Python 3.8+ 标准库（不需要 pip install）。

### Docker

```bash
docker build -t watchparty .
docker run -d -p 8080:8080 watchparty
```

### Render（公网，推荐）

1. 把 `watchparty/` 推到 GitHub 仓库；
2. Render → New → Web Service → 选仓库，Build 留空，Start Command 填
   `python3 server.py --port $PORT --host 0.0.0.0`（或用根目录的 `render.yaml` 一键 Blueprint，Dockerfile 也认）；
3. 部署完把 `https://xxx.onrender.com/?room=XXXX` 发给朋友。
   WebSocket 走 `wss://`，Render 的 TLS 终止后就是普通 TCP 转发，服务端无需改。

### 其他

- Railway / Fly.io / 任意 VPS：`python3 server.py --port $PORT`，反代记得开 WebSocket upgrade。
- 临时公网（本机启动后）：`cloudflared tunnel --url http://127.0.0.1:8800` 之类。

## 用

1. 打开首页 → 昵称 + 房间号 → 进入
2. 点右上角 `复制邀请链接` 发给朋友
3. 点 `🎬 片源` 选片子 → `▶` 开始播放；谁都可以暂停/拖动（房主可在「成员」里改成仅房主可控）
4. 右侧（手机上右下角气泡）聊天；大屏下方一排表情是弹幕
5. 桌面快捷键：空格 播放/暂停、← → 快退/快进 5s、F 全屏

## 服务端协议（WebSocket `/ws`，JSON）

| 客户端 → 服务端 | 说明 |
|---|---|
| `{t:"join",room,name,cid}` | 进房（cid 相同视为同一人重连，旧连接会被踢） |
| `{t:"chat",text}` / `{t:"reaction",emoji,x}` / `{t:"typing",on}` | 聊天 / 弹幕 / 输入状态 |
| `{t:"video",video:{url,title,kind}}` | 换片（全员重置到 0s 暂停） |
| `{t:"ctl",action:"play"\|"pause"\|"seek"\|"rate",time,rate}` | 播放控制 |
| `{t:"room",control:"all"\|"host"}` | 房主设置控制模式 |
| `{t:"ping",c}` | 心跳 + 对时 |

| 服务端 → 客户端 | 说明 |
|---|---|
| `welcome` | `{you, room:{video,play,host,control,members,serverNow}, chat:[...]}` 进房快照 + 最近 80 条聊天 |
| `members` / `chat` / `typing` / `reaction` / `toast` | 广播 |
| `ctl` | `{action,by,byCid,playing,time,rate,ts}` 权威播放状态（`time` 已按经过时间换算） |
| `video` | `{video,by}` |
| `room` / `host` | 设置变更 / 房主移交 |
| `pong` | `{c,serverNow}` 用于估算时钟偏移 |

其它 HTTP 端点：`/`（页面）、`/health`（`{ok,rooms,members}`）、`/media/*`（带 `Range` 的 206 分段，保证视频可拖动）。

片库代理端点（避免浏览器跨域，只转发 `/emby/` 下的 GET）：
- `GET /api/emby-config` → `{base}`（默认 MediaHub 地址，来自 `MEDIAHUB_BASE` 环境变量）
- `GET /api/emby?base=<媒体库地址>&path=<urlencoded /emby/…>` → 透传 MediaHub 的 Emby JSON（`/emby/UserViews`、`/emby/Users/u1/Items?ParentId=…`、`/emby/Items/{id}/PlaybackInfo`、`/emby/Shows/{id}/Episodes`）
- 非 PlaybackInfo 的结果在内存里缓存 120 秒（列表/分类秒开）；返回 502 表示上游不可达
- 若代理不可用（静态托管 / Minis 预览），前端会自动直连 MediaHub（它带 `Access-Control-Allow-Origin: *`）
- 选片后播放地址 = `PlaybackInfo → MediaSources[0].DirectStreamUrl`（MediaHub 会 302 到 webdav 直链或 m3u8，浏览器直接拉，不经本服务中转）

### 防止 Render 免费实例休眠

Render 免费 Web Service 15 分钟没人访问就会休眠（下次打开要 30–60 秒唤醒），**Render 平台本身不允许关掉这个行为**（只有升级到 Starter 付费实例才常驻）。免费方案是让它「一直有人来敲一下」：
- 仓库里带了 `.github/workflows/keepalive.yml`：GitHub Actions 每 10 分钟 `curl` 一次 `/health`，把 15 分钟的空闲计时器清零，免费公开仓库 Actions 不花额度
- 注意：公开仓库 60 天没有任何提交，GitHub 会自动停用定时工作流 —— 偶尔提交一次或去 Actions 点一次「Run workflow」即可恢复
- 想更稳可以再挂一个外部监控（cron-job.org / UptimeRobot 免费版 5 分钟一次）当双保险；升级 Render Starter（约 $7/月）则彻底不用管
- 工作流文件就在仓库 `.github/workflows/keepalive.yml`（如因权限没推上去：GitHub 网页 → Add file → Create new file → 文件名填 `.github/workflows/keepalive.yml` → 粘贴下面内容 → Commit）：

```yaml
name: keepalive
on:
  schedule:
    - cron: "*/10 * * * *"
  workflow_dispatch: {}
jobs:
  ping:
    runs-on: ubuntu-latest
    steps:
      - run: curl -sS -m 40 -o /dev/null -w "health: %{http_code}\n" "https://watchparty-jmwx.onrender.com/health" || true
```

> 小贴士：MediaHub 里有的条目上游已失效会返回 `NoMediaError`，弹窗底部会提示「拿不到可播地址，换一部试试」；`mkv` 容器浏览器多半放不了，挑 `mp4` 的更稳（「1080p·手机可播」这个库命中率较高）。

## 已知限制

- 房间状态全在内存里：进程重启后房间（聊天记录、当前片源）清空。
- 不做账号/鉴权：知道房间号就能进，适合朋友之间。
- 视频文件不经过服务器（只做 302 给客户端直连），所以片源地址要对方也能访问；跨域不受影响（直接 `src`，不读像素）。
- 本地文件同看要求大家有同一部片子并各自选择，服务端只同步时间轴，不传文件。

<!-- keepalive: 长循环版已上线（5.5h × 每 9 分钟 ping，自动接力）-->
