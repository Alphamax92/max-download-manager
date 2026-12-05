# MDM — Modern Download Manager ⚡

MDM is a clean-room, next-generation download accelerator and BitTorrent client engineered to replace and surpass **Internet Download Manager (IDM)** and **Free Download Manager (FDM)**.

---

## 🌟 Key Innovations Over IDM & FDM

1. **Zero-Merge Sparse Direct Writes**:
   - IDM creates separate temporary files for each connection and freezes at 99% while sequentially merging gigabytes of data.
   - MDM pre-allocates a sparse file upfront and writes network packets directly to their exact byte offsets (`pwrite`). **Zero-second merge overhead**.
2. **Omniscient Duplicate Detection & File Ledger**:
   - If you attempt to download a file you already downloaded previously—even if you **renamed** it, **moved** it to another folder, or **deleted** it—MDM pre-flights the request (inspecting `ETag`, `Content-Length`, `InfoHash`, and OS File IDs) and presents an actionable prompt:
     - *"You already have this file at `D:\Archives\Setup.exe`. [Open File] [Reveal in Explorer] [Re-download]"*
     - *"You previously downloaded this file on Oct 14, but it was deleted. [Re-download]"*
3. **FDM-Style Chrome Torrent & Magnet Interception**:
   - Intercepts clicks on `magnet:?xt=urn:...` schemes and captures `.torrent` file downloads in Chrome before they hit the disk.
   - Resolves magnet metadata in 1–2 seconds via BEP 9 DHT before connecting to the full swarm.
   - Supports **Sequential Streaming Mode** to preview video files in VLC while downloading.
4. **Dynamic Segmentation Supervisor**:
   - Continuously monitors active connection speeds and dynamically halves the largest remaining unfinished chunk whenever an idle worker is available.
5. **Modern Fluid UI (Emil Kowalski Motion Principles)**:
   - Obsidian high-contrast dark aesthetic (no generic purple SaaS gradients).
   - Physical spring transitions on dynamic segment bars, live telemetry sparklines, and a Raycast-style command palette (`Ctrl+K`).

---

## 📁 Repository Structure

```
mdm/
├── packages/
│   ├── core/                      # Daemon engine & protocol handlers
│   │   ├── src/
│   │   │   ├── engine/            # Dynamic supervisor & sparse pwrite writer
│   │   │   ├── ledger/            # SQLite Omniscient Ledger & OS File Tracker
│   │   │   ├── torrent/           # Magnet parser & BitTorrent coordinator
│   │   │   ├── server/            # RPC API server & Chrome Native Messaging Host
│   │   │   └── index.js           # Core Daemon Bootstrapper
│   │   └── package.json
│   │
│   ├── extension/                 # Manifest V3 Chrome Extension
│   │   ├── manifest.json
│   │   ├── background.js          # .torrent interceptor & download router
│   │   ├── content.js             # Magnet click hook & floating video grabber
│   │   ├── popup.html             # Quick action popup
│   │   └── popup.js
│   │
│   └── ui/                        # Desktop Dashboard UI
│       ├── index.html             # High-craft dashboard interface
│       ├── style.css              # Obsidian theme & physical motion tokens
│       └── app.js                 # Dynamic chunk visualizer & telemetry sparkline
│
├── mdm-native-host.bat            # Windows launcher for Chrome Native Host
├── mdm-native-host.json           # Native messaging manifest
├── register-chrome-host.bat       # Windows registry registration script
└── package.json
```

---

## 🚀 Quick Start Guide

### 1. Launch the MDM Daemon & Dashboard
Run the following in your terminal:
```bash
node packages/core/src/index.js
```
The Core Daemon and Desktop Dashboard will start on:
👉 **`http://127.0.0.1:8765`**

### 2. Install the Chrome Extension
1. Open Google Chrome and navigate to `chrome://extensions/`.
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select the folder:
   `packages/extension`
4. The MDM Integration Module is now active.

### 3. Register Native Messaging Host (Windows)
Double-click `register-chrome-host.bat` (or run it in Command Prompt) to link Chrome's native messaging pipeline to MDM.

---

## 🛠️ API & Ledger Endpoints

- `POST /api/probe`: Runs pre-flight check on URL or Magnet link to detect duplicates without downloading data.
- `POST /api/download`: Triggers multi-connection dynamic segmentation download.
- `POST /api/torrent`: Triggers torrent / magnet download.
- `GET /api/downloads`: Lists all ledger records and download history.
- `POST /api/action`: Opens file or reveals folder in Windows Explorer (`OPEN_FILE`, `REVEAL_FOLDER`).
