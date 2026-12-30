<div align="center">
  <img src="packages/tokens/public/mark.svg" alt="KuriTV" width="92" height="92" />
  <h1>KuriTV</h1>
  <p><strong>An All-in-One Cross-Platform Media Player</strong></p>
  <p>Multi-source search, curated picks, live TV, offline downloads, and LAN casting — ready out of the box on desktop or self-hosted via Docker.</p>
  <p>
    <a href="README.md">简体中文</a> · English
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
    <a href="#desktop-download">Download Desktop</a> ·
    <a href="#self-hosting-with-docker-web">Docker Deploy</a> ·
    <a href="#highlights">Highlights</a> ·
    <a href="#keyboard-shortcuts">Shortcuts</a> ·
    <a href="#faq">FAQ</a>
  </p>
</div>

---

## Highlights

- **Multi-Source Search & Deduplication**
  Browse movies, TV series, short dramas, anime, variety shows, documentaries, and live TV in one place. Automatically merges duplicate titles across sources, with curated featured picks, multi-facet filtering, and sorting by popularity, recency, or rating.
- **Smart Route Selection & Seamless Switching**
  Automatically benchmarks and picks fast, high-resolution streams on startup with automatic failover when a route stalls. Switch resolutions or sources mid-playback smoothly without black-screen reloads.
- **Cinema-Grade Player & Full Subtitles**
  Plays HLS, FLV / MPEG-TS, and MP4 streams seamlessly. Supports external SRT / WebVTT and full ASS / SSA styled subtitles with timing offset controls, 9 playback speeds (`0.5× – 3×`), A–B loop, single-episode repeat, auto-next, cross-source resume, Picture-in-Picture, and frame capture.
- **Offline Downloads & Local Media** *(Desktop)*
  Download single movies or full seasons with resumable multi-task scheduling for offline viewing. Play local video files or direct URLs, with automatic FFmpeg compatibility playback for unsupported local containers/codecs.
- **Cast to Your TV** *(Desktop)*
  Auto-discovers DLNA TVs and streaming boxes on your local network with remote playback controls, plus LAN AirPlay sharing links.
- **Private & Local-First**
  Works out of the box on desktop with built-in signed auto-updates, or self-host a private web instance with password protection via Docker. Watch history, favorites, and source lists stay local on your device with one-click JSON backup and restore.

## Desktop vs. Web

| Capability | Desktop App (Recommended) | Web App (Docker Self-Hosted) |
| --- | :---: | :---: |
| Multi-source search, featured carousel, filters & live TV | Yes | Yes |
| Smart failover, seamless quality/source switching, ASS/SRT subtitles & resume | Yes | Yes |
| Offline batch downloads, local files & FFmpeg compatibility playback | Yes | — |
| LAN DLNA casting & AirPlay sharing | Yes | — |
| One-click in-app auto-updates | Yes | Updated with container |
| Password-protected remote access from any browser | — | Yes |

## Desktop Download

Download the installer for your platform from [GitHub Releases](https://github.com/ninja0404/KuriTV/releases):

| Platform | Package | Notes |
| --- | --- | --- |
| **macOS (Apple Silicon)** | `*_aarch64.dmg` | For M1 / M2 / M3 / M4 Macs — drag into Applications |
| **macOS (Intel)** | `*_x64.dmg` | For Intel Macs — drag into Applications |
| **Windows** | `*_x64-setup.exe` | Run the installer |
| **Linux** | `*.deb` / `*.AppImage` | `.deb` for Debian / Ubuntu; `.AppImage` for universal distros |

Installed desktop apps can check and install updates automatically or manually under **Settings → About KuriTV**.

<details>
<summary><strong>macOS says "KuriTV is damaged" or "unidentified developer" on first launch?</strong></summary>

Because the macOS build is not notarized with a paid Apple Developer certificate, Gatekeeper may block the first launch. After moving `KuriTV.app` into `/Applications`, allow it using either method:

1. **Terminal (recommended)**:
   ```sh
   xattr -cr /Applications/KuriTV.app
   ```
2. **System Settings**: Dismiss the warning, open **System Settings → Privacy & Security**, scroll down to the KuriTV notice, and click **Open Anyway**.

</details>

## Self-Hosting with Docker (Web)

Deploy a private web instance on your NAS, home server, or VPS and watch from any phone, tablet, or browser with the exact same interface as the desktop app.

### Option 1: Docker Run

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

Open `http://<your-server-ip>:8787` in your browser.

### Option 2: Docker Compose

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
      # Enable when deployed behind a reverse proxy (Nginx / Caddy / Cloudflare):
      # KURITV_TRUST_PROXY: "true"
```

> **Security Note**: Without `KURITV_PASSWORD`, anyone who can reach the port can use the node. Always set a strong password and enable HTTPS via a reverse proxy before exposing the service publicly.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `KURITV_PASSWORD` | — | Protects the web app and API with a login password |
| `KURITV_NODE_NAME` | `KuriTV Node` | Display name of the node |
| `PORT` | `8787` (Docker) | Listening port (`0.0.0.0:<PORT>`) |
| `KURITV_BIND` | `127.0.0.1:8787` | Full bind address; overrides `PORT` |
| `KURITV_ENABLE_PROXY` | `true` | Enable built-in media proxy (`false` for metadata-only mode) |
| `KURITV_TRUST_PROXY` | `false` | Trust forwarded client IP headers behind a reverse proxy |
| `KURITV_RATE_LIMIT_PER_MIN` | `240` | Per-IP API request limit per minute (`0` disables) |
| `KURITV_CORS_ORIGINS` | — | Allowed cross-origin web frontends (comma-separated or `*`) |
| `KURITV_SECRET` | — | Custom session signing secret (optional) |
| `KURITV_CACHE` | `true` | Toggle in-memory cache for charts and search results |
| `KURITV_STATIC_DIR` | — | Static web directory (preconfigured in the Docker image) |

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `⌘ K` / `Ctrl K` | Focus search bar (or paste a direct video URL and press Enter) |
| `Space` | Play / Pause |
| `←` / `→` | Seek backward / forward 10 seconds |
| `,` / `.` | Step backward / forward while paused |
| `[` / `]` | Decrease / increase playback speed (`0.5× – 3×`) |
| `A` / `B` | Set A–B loop start / end markers |
| `N` | Next episode |
| `↑` / `↓` | Volume up / down |
| `M` | Mute / unmute |
| `F` | Toggle fullscreen |
| `Esc` | Close panel, exit fullscreen, or go back |
| `⌘ [` / `Alt ←` | Navigate back *(Desktop)* |

## FAQ

<details>
<summary><strong>How do I add custom video sources or IPTV playlists?</strong></summary>

Open **Settings → Manage Sources** and click **Add Source**. Paste any MacCMS VOD endpoint or M3U / IPTV playlist URL — KuriTV automatically validates connectivity and detects categories. You can also batch-check source health and toggle sources on or off at any time.

</details>

<details>
<summary><strong>Local videos have no audio/video or fail to decode on desktop?</strong></summary>

Built-in webviews have limited codec support (e.g., certain MKV containers, HEVC, or AC3/DTS tracks). Install `ffmpeg` (including `ffprobe`) and ensure it is in your system `PATH` — the desktop app will automatically remux/transcode incompatible local files on the fly.

</details>

<details>
<summary><strong>How do I back up or transfer my sources, favorites, and watch history?</strong></summary>

All user data is stored locally. Open **Settings → Data & Backup** (or **Node & Data** on Web) and click **Export JSON** to save a backup file, then **Import Backup** on any other device or client to restore everything.

</details>

<details>
<summary><strong>How do I connect the web app to a different KuriTV Node?</strong></summary>

Open **Settings → Node & Data** in the web app, enter your node URL (e.g. `https://node.example.com`), and click **Switch Node**. Leave the field empty to use the default same-origin node.

</details>

<details>
<summary><strong>How do I build from source?</strong></summary>

Requires **Node.js 24+**, **Rust stable**, and [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for desktop bundles:

```sh
npm ci

# Run web + standalone node locally (two terminals)
npm run dev:node
npm run dev:web

# Or build a single-binary node serving the web UI
npm run build:web && npm run build:node
KURITV_STATIC_DIR=apps/web/dist ./target/release/kuritv-node

# Or package a desktop installer (dmg / nsis / deb / appimage)
npm run tauri -- build --ci --bundles dmg -- --locked
```

</details>

## Disclaimer, Credits & License

- **Disclaimer**: KuriTV is an open-source media aggregation and playback client. It does not host, store, or distribute any media content. All metadata and streams come from third-party public endpoints or user-configured sources. Please comply with applicable local laws and copyright regulations.
- **Credits**: Third-party open-source libraries, icons, and references are listed in [CREDITS.md](CREDITS.md).
- **License**: Released under the [MIT License](LICENSE).
