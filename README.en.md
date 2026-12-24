<div align="center">

<img src="docs/assets/hero-banner-en-v10.png" alt="AionUi Bridge Plugin Hero Banner" width="100%" />

<br/><br/>

[![CI](https://github.com/tianmenglele/aionui-bridge-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/tianmenglele/aionui-bridge-plugin/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-8B5CF6?style=flat-square)](package.json)
[![Bundled in ClaudeBridge](https://img.shields.io/badge/ClaudeBridge-Bundled-10B981?style=flat-square)](https://github.com/tianmenglele/ClaudeBridge)
[![License: MIT](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](LICENSE)

[简体中文](README.md) · **English** · [Dual-Mode Architecture](#dual-mode-architecture) · [14 Patches](#14-toggleable-patches) · [Benchmarks](#real-world-benchmarks) · [Quick Start](#quick-start) · [Security](#security--verification)

</div>

---

**AionUi Bridge Plugin** is a **zero-dependency** enhancement engine for **[AionUi](https://github.com/iOfficeAI/AionUi)**. It ships **bundled inside [ClaudeBridge](https://github.com/tianmenglele/ClaudeBridge)** out of the box, and also runs **completely standalone** on loopback (`127.0.0.1:3091`) with no VPS required.

---

## Dual-Mode Architecture

<div align="center">
  <img src="docs/assets/architecture-v10.png" alt="AionUi Bridge Plugin Dual-Mode Architecture" width="100%" />
</div>

| Mode | Best For | How to Launch | Included Capabilities |
|:--|:--|:--|:--|
| **Bundled in ClaudeBridge** *(Recommended)* | Using VPS Claude + AionUi together | Included automatically with ClaudeBridge | All 14 patches + multi-AI stealth bridge + **5G mTLS mobile access** |
| **Standalone Local Sidecar** | Local-only AionUi users (no VPS) | `node bin/plugin-server.js` | All 14 patches + team roles + native fast guard + SSE hub + DB slim |

---

## 14 Toggleable Patches

Every enhancement is independently toggled via `ui-prefs.json` and conditionally injected into `app.asar` — select all, fixes & media only, none, or restore vanilla AionUi in one click.

| Group | Features | What It Fixes |
|:--|:--|:--|
| **Fixes & UX** *(5)* | Universal image/file paste & drag-drop + image-only send, localized context menu, send shortcut & follow-up mode, Windows `/c:/` & `\\?\` path compat, quit/relaunch race fix | Ends lost pastes, broken local image paths, 6-second quit hangs, and relaunch crashes |
| **Media & UI** *(7)* | Inline video/audio player (`0.5x–2.0x` vertical speed menu), gallery/table styling & lightbox, one-click image copy/download, compact team icon tabs, sidebar project folders/pinned list & `Ctrl+K` full-text search, official Agents connect/disconnect & rate-limit auto-reconnect, live subagent/task progress | Smooth video playback, readable Markdown tables, fast navigation across large histories |
| **Widgets** *(2)* | Live multi-AI quota widget (Claude / Antigravity / Cursor / Codex), configurable AI team roles & protected-rules modal | Track usage limits live and manage role routing & safety rules visually |

> **4-Layer Update Resilience**: `inspectAsarPatchState` fingerprint checks → cross-version ESM/CJS fallback → 10s watchdog polling → Windows logon auto-heal task (`AionUi-Patch-Guard`).

---

## Real-World Benchmarks

<div align="center">
  <img src="docs/assets/perf-benchmark-v10.png" alt="AionUi Bridge Plugin Real-World Benchmarks" width="100%" />
</div>

Measured on a **273.9 MB** real AionUi SQLite database (7-run Windows median):

| Operation | Before | After | Key Mechanism |
|:--|:--|:--|:--|
| Efficiency stats read | `2,829.9 ms` | **`0.21 ms`** *(warm)* | SQLite `rowid` incremental watermark cache |
| Live activity read (29.7k rows) | `196.8 ms` | **`0.41 ms`** | `rowid` cursor + on-demand total count |
| All-team sidebar status | `91.1 ms` | **`0.37 ms`** | O(1) mailbox watermark + per-pass snapshot cache |
| Hook secondary invoke | `87.4 ms` *(Python)* | **`57.1 ms`** *(native `.exe`)* | Zero-dep Windows `csc.exe` fast guard with fail-closed Python fallback |
| Context inflation & 422 loop | `99%` / `1.35M` false reads, 5s `422` loop | **Deflated real usage + `/compact` cooldown** | Auto-deflates legacy `_meta.cached_read_tokens` rows; routes Claude leaders to `/compact` |

---

## Quick Start

### Option 1: Bundled in ClaudeBridge *(Recommended)*

Clone or download **[ClaudeBridge](https://github.com/tianmenglele/ClaudeBridge)** — all 38 runtime files are already bundled under `plugins/aionui-bridge-plugin/`. Manage toggles and updates directly in `/modules`.

### Option 2: Standalone Local Sidecar *(No VPS Required)*

```bash
git clone https://github.com/tianmenglele/aionui-bridge-plugin.git
cd aionui-bridge-plugin
node bin/plugin-server.js
# Loopback-only endpoint: http://127.0.0.1:3091
```

### Note on `aion-extension.json`

Upstream AionUi `AionHub spec v0` currently exposes `contributes.acpAdapters` natively only. Renderer injection, localized context menu, quit-relaunch fixes, and local static proxying are handled by this package's patcher and loopback HTTP sidecar.

---

## Repository Layout

| Path | Responsibility |
|:--|:--|
| `index.js` / `server/host-bridge.js` | Unified plugin entrypoint and host adapter (ClaudeBridge or standalone) |
| `bin/plugin-server.js` / `bin/acp-stdio-proxy-entry.js` | Loopback `127.0.0.1:3091` sidecar and ACP stdio launcher |
| `server/aionui-media-patch.js` + `server/media-patch/` | 14-feature catalog, atomic ASAR I/O, and 4-layer auto-heal patcher |
| `server/team-roles-engine.js` + `server/team-roles/` | Team roles, global rules, pre-work council, and native Windows fast guard |
| `server/live-activity-reader.js` + `server/live-events-hub.js` | SQLite `rowid` incremental reader, rollup deflation, and SSE hub |
| `server/model-routing-engine.js` | Four-pool quota awareness, domain tier routing, and feedback tuning |
| `server/side-question-engine.js` + `server/aionui-db-slim.js` | Non-disruptive side-question interject and safe DB blob slimmer |
| `server/aionui-remote-access.js` | Optional 5-layer `aion_ns` + zero-log Caddy mTLS mobile access (with ClaudeBridge) |
| `public/` | Renderer scripts (media enhance, team roles/HUD, quota widget, rules modal) |

---

## Security & Verification

- **Loopback-only by default**: Standalone server binds strictly to `127.0.0.1:3091`; protected credential directories fail closed to the Python guard.
- **Zero runtime npm dependencies**: Requires only Node.js `>=22.13.0` built-ins (including `node:sqlite`).

```bash
npm run check          # Recursive syntax check across all 36 JS files
npm test               # 6 isolated test suites (HTTP, quota, DB slim, interject, SSE, live activity)
npm pack --dry-run     # Confirm 38 clean runtime files (no tests or doc assets bundled)
```

## License

[MIT](LICENSE) · Security policy: [SECURITY.md](SECURITY.md) · Changelog: [CHANGELOG.md](CHANGELOG.md)
