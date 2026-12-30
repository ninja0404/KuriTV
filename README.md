<div align="center">
  <img src="packages/tokens/public/mark.svg" alt="KuriTV" width="92" height="92" />
  <h1>KuriTV</h1>
  <p><strong>栗狐TV · 开箱即用的跨平台聚合影视播放器</strong></p>
  <p>聚合搜索、高分精选、电视直播、离线缓存与局域网投屏，桌面端与自托管网页端一站式观影体验</p>
  <p>
    简体中文 · <a href="README.en.md">English</a>
  </p>
  <p>
    <a href="https://github.com/ninja0404/KuriTV/releases">
      <img src="https://img.shields.io/github/package-json/v/ninja0404/KuriTV?label=version&style=flat-square&color=ff681e" alt="Version" />
    </a>
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Web-ffab70?style=flat-square&labelColor=2b3137" alt="Platforms" />
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/ninja0404/KuriTV?style=flat-square&color=2b3137" alt="License" />
    </a>
  </p>
  <p>
    <a href="#下载桌面端">下载桌面端</a> ·
    <a href="#docker-自托管部署网页版">Docker 部署</a> ·
    <a href="#功能亮点">功能亮点</a> ·
    <a href="#快捷键一览">快捷键</a> ·
    <a href="#常见问题">常见问题</a>
  </p>
</div>

---

## 功能亮点

- **多源聚合搜索，告别逐站翻找**
  覆盖电影、电视剧、短剧、动漫、综艺、纪录片与电视直播；自动去重合并不同片源的同名剧集，提供高分精选轮播，支持按地区、题材、年份、连载进度筛选及最热 / 最新 / 高分排序。
- **智能测速选线，无缝切换画质**
  起播自动挑选流畅清晰的线路，遇到失效或卡顿自动切换备选源；观影过程中切换画质或片源顺滑衔接，无需重新加载黑屏。
- **影院级播放与完整字幕支持**
  支持 HLS、FLV / MPEG-TS、MP4 等常见流媒体格式；支持外挂 SRT / WebVTT 与 ASS / SSA 特效字幕及时间轴偏移微调；提供 `0.5× – 3×` 九档倍速、A–B 片段循环、单集循环、自动连播、跨片源断点续播、画中画与静帧截图。
- **离线缓存与本地视频直放**（桌面端）
  支持单片与整季批量离线下载、断点续传和并发任务调度，无网环境也能流畅观看；支持打开本地视频文件或直链播放，遇到特殊格式可调用本机 FFmpeg 自动兼容播放。
- **一键投屏到客厅大屏**（桌面端）
  自动发现同一局域网内的 DLNA 电视与盒子并控制播放进度和音量，同时支持 AirPlay 投屏链接。
- **轻量私有部署，数据本地掌控**
  桌面端零依赖开箱即用，支持应用内自动更新；也可通过 Docker 在 NAS 或服务器上部署私人网页版并开启密码保护。片源配置、观看历史与收藏全部保存在本地，支持 JSON 一键备份与恢复。

## 形态选择

| 功能 | 桌面客户端（推荐） | 网页版（Docker 自托管） |
| --- | :---: | :---: |
| 多源聚合搜索、高分精选、频道筛选与电视直播 | 支持 | 支持 |
| 智能选线、无缝切画质/切源、ASS/SRT 字幕、续播与收藏 | 支持 | 支持 |
| 离线批量下载、本地文件播放与 FFmpeg 兼容播放 | 支持 | — |
| 局域网 DLNA 投屏 / AirPlay 共享 | 支持 | — |
| 应用内一键检查并覆盖更新 | 支持 | 随镜像部署更新 |
| 访问密码保护、多端浏览器随时访问 | — | 支持 |

## 下载桌面端

前往 [GitHub Releases](https://github.com/ninja0404/KuriTV/releases) 下载对应系统的安装包：

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| **macOS (Apple Silicon)** | `*_aarch64.dmg` | 适用于 M1 / M2 / M3 / M4 芯片 Mac，拖入「应用程序」即可 |
| **macOS (Intel)** | `*_x64.dmg` | 适用于 Intel 芯片 Mac，拖入「应用程序」即可 |
| **Windows** | `*_x64-setup.exe` | 双击安装程序完成安装 |
| **Linux** | `*.deb` / `*.AppImage` | Debian / Ubuntu 推荐使用 `.deb`，其他发行版可直接运行 `.AppImage` |

已安装的桌面客户端可在 **「设置 → 关于 KuriTV」** 中自动或手动检查并一键升级。

<details>
<summary><strong>macOS 首次打开提示「已损坏」或「无法验证开发者」怎么办？</strong></summary>

由于安装包未经过 Apple 付费开发者公证，macOS Gatekeeper 首次启动时可能会拦截。将 `KuriTV.app` 拖入「应用程序」后，任选以下一种方式放行即可：

1. **终端放行（推荐）**：打开「终端」执行：
   ```sh
   xattr -cr /Applications/KuriTV.app
   ```
2. **系统设置放行**：首次双击弹窗点击「完成」后，前往 **系统设置 → 隐私与安全性**，在底部找到 KuriTV 提示并点击 **「仍要打开」**。

</details>

## Docker 自托管部署（网页版）

适合在家庭 NAS、软路由或云服务器上部署私人网页版，手机、平板和电脑打开浏览器即可访问，并与桌面端享有相同的观影界面。

### 方式一：Docker 直接运行

```sh
git clone https://github.com/ninja0404/KuriTV.git
cd KuriTV
docker build -f apps/node/Dockerfile -t kuritv-node .
docker run -d \
  --name kuritv \
  --restart unless-stopped \
  -p 8787:8787 \
  -e KURITV_PASSWORD="change-me" \
  kuritv-node
```

启动后在浏览器访问 `http://<你的服务器IP>:8787` 即可使用。

### 方式二：Docker Compose

```yaml
services:
  kuritv:
    build:
      context: .
      dockerfile: apps/node/Dockerfile
    image: kuritv-node:latest
    container_name: kuritv
    restart: unless-stopped
    ports:
      - "8787:8787"
    environment:
      KURITV_NODE_NAME: "KuriTV"
      KURITV_PASSWORD: "change-me"
      # 若通过 Nginx / Caddy 等反向代理暴露到公网，建议开启：
      # KURITV_TRUST_PROXY: "true"
```

> **安全提示**：未设置 `KURITV_PASSWORD` 时节点处于开放状态，任何可访问该端口的设备均可使用。暴露到公网前强烈建议设置强密码，并通过反向代理启用 HTTPS。

### 常用环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `KURITV_PASSWORD` | — | 设置访问密码，启用后进入网页需输入密码解锁 |
| `KURITV_NODE_NAME` | `KuriTV Node` | 节点显示名称 |
| `PORT` | `8787`（容器默认） | 服务监听端口（监听 `0.0.0.0:<PORT>`） |
| `KURITV_BIND` | `127.0.0.1:8787` | 指定完整监听地址与端口，优先级高于 `PORT` |
| `KURITV_ENABLE_PROXY` | `true` | 是否开启媒体流代理；设为 `false` 仅提供片源检索 |
| `KURITV_TRUST_PROXY` | `false` | 位于 Nginx / Caddy / Cloudflare 等反向代理后时设为 `true` |
| `KURITV_RATE_LIMIT_PER_MIN` | `240` | 单个 IP 每分钟请求上限，设为 `0` 关闭限流 |
| `KURITV_CORS_ORIGINS` | — | 允许外部网页跨域连接本节点的来源（逗号分隔或 `*`） |
| `KURITV_SECRET` | — | 自定义登录会话签名密钥（可选） |
| `KURITV_CACHE` | `true` | 榜单与检索内存缓存开关 |
| `KURITV_STATIC_DIR` | — | 指定静态网页目录（Docker 镜像已自动配置） |

## 快捷键一览

| 按键 | 功能 |
| --- | --- |
| `⌘ K` / `Ctrl K` | 快速聚焦搜索框（也可直接粘贴视频链接回车播放） |
| `空格` | 播放 / 暂停 |
| `←` / `→` | 快退 / 快进 10 秒 |
| `,` / `.` | 暂停时逐帧微调进度 |
| `[` / `]` | 降低 / 提高播放倍速（`0.5× – 3×`） |
| `A` / `B` | 设置 A–B 片段循环起止点 |
| `N` | 播放下一集 |
| `↑` / `↓` | 调高 / 调低音量 |
| `M` | 静音 / 取消静音 |
| `F` | 进入 / 退出全屏 |
| `Esc` | 依次关闭面板、退出全屏或返回上一页 |
| `⌘ [` / `Alt ←` | 桌面端返回上一级 |

## 常见问题

<details>
<summary><strong>如何添加自定义片源或导入订阅？</strong></summary>

前往 **「设置 → 管理片源」**，点击 **「添加片源」** 即可输入 MacCMS 点播接口地址或 M3U / IPTV 直播清单地址，应用会自动校验可用性并识别分类；也可一次性检测全部片源的连通状态，随时启用、停用或删除不需要的源。

</details>

<details>
<summary><strong>桌面端播放本地视频有声音没画面，或提示格式不受支持怎么办？</strong></summary>

浏览器内核原生支持的视频封装与音频编码有限（例如部分 MKV、HEVC 或 AC3/DTS 音轨）。在本机安装 `ffmpeg`（包含 `ffprobe`）并确保其位于系统环境变量 `PATH` 中，KuriTV 桌面端会自动对不兼容的本地文件进行实时兼容转码播放。

</details>

<details>
<summary><strong>如何备份片源、收藏与观看进度，或在不同设备间迁移？</strong></summary>

所有个人数据均保存在本地浏览器/客户端中。前往 **「设置 → 数据与备份」**（网页端为「节点与数据」），点击 **「导出 JSON」** 即可保存完整备份文件；在新设备或另一端点击 **「导入备份」** 即可恢复片源、设置、收藏与观看历史。

</details>

<details>
<summary><strong>如何在网页端连接其他 KuriTV Node 节点？</strong></summary>

在网页端前往 **「设置 → 节点与数据」**，输入目标节点的地址（如 `https://node.example.com`）并点击 **「切换节点」** 即可；地址留空则默认使用当前同源节点。

</details>

<details>
<summary><strong>如何从源码自行编译运行？</strong></summary>

环境需安装 **Node.js 24+** 与 **Rust stable**（构建桌面端另需 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)）：

```sh
npm ci

# 启动网页版 + 本地节点（分别在两个终端运行）
npm run dev:node
npm run dev:web

# 或编译一体化单二进制节点并托管网页
npm run build:web && npm run build:node
KURITV_STATIC_DIR=apps/web/dist ./target/release/kuritv-node

# 或打包桌面端安装包（macOS 为 dmg，Windows 为 nsis，Linux 为 deb / appimage）
npm run tauri -- build --ci --bundles dmg -- --locked
```

</details>

## 免责声明与致谢

- **免责声明**：KuriTV 仅为开源媒体聚合与播放工具，本身不存储、不托管、亦不分发任何影视或直播内容。所有媒体信息与播放流均来自第三方公开网络或用户自行配置的接口，请遵守所在地区的相关法律法规并尊重版权。
- **开源致谢**：第三方开源组件、图标与参考索引详见 [CREDITS.md](CREDITS.md)。
- **开源协议**：本项目基于 [MIT License](LICENSE) 开源。
