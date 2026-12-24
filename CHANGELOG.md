# Changelog

## [1.0.0]

Initial standalone release extracted from **ClaudeBridge** into an independently installable, testable, and runnable plugin package for **AionUi** (`manifest.json`, `index.js`, `server/host-bridge.js`).

### Added
- **Standalone HTTP Sidecar (`bin/plugin-server.js`)**: Loopback-only (`127.0.0.1:3091`) local server enabling ASAR patching, team roles, live activity SSE, DB slimming, and side-question interject without requiring ClaudeBridge or a VPS.
- **AionHub Extension Manifest (`aion-extension.json`)**: Registers the `claudebridge-acp` stdio adapter via `contributes.acpAdapters` (`AionHub spec v0`).
- **Modular Backend & Lifecycle Workers**: Split plugin runtime into focused modules under `server/` and `public/`, including `server/aionui-generating-log.js`, `server/session-health-worker.js`, `public/claudebridge-rules-modal.js`, and isolated test suite (`npm run check`, `npm test`).
- **Media Inline Player & UI ASAR Patcher (`server/aionui-media-patch.js`, `public/aionui-media-enhance.js`)**:
  - Inline audio/video player with Bilibili-style vertical speed menu (`0.5x–2.0x`).
  - Multi-image gallery & native lightbox, one-click image copy/download, universal file paste/drag-drop, native Chinese context menu, composer shortcut/queue preferences, Windows path compatibility, quit/relaunch race fix, and `scripts/ensure-aionui-patch.ps1` logon self-heal.
- **Team Roles, Live Activity & SSE Hub (`server/team-roles-engine.js`, `server/aionui-team-roles.js`, `server/team-roles-aionui-adapter.js`, `server/live-activity-reader.js`, `server/live-events-hub.js`, `public/aionui-team-roles.js`)**: Configurable multi-AI team roles, global rules, project folders/pinning, real-time SSE status stream, disabled-member blocking, and full-text dialog search.
- **Model Routing & Quota Widget (`server/model-routing-engine.js`, `public/aionui-quota-widget.js`)**: Four-pool quota awareness, task-domain tier routing, and dynamic feedback telemetry.
- **Safe DB Slimmer & Side-Question Interject (`server/aionui-db-slim.js`, `server/aionui-db-slim-worker.js`, `server/side-question-engine.js`)**: Prunes bloated historical tool blobs/base64 images safely and supports non-disruptive side questions during active runs.
- **Native Windows Fast Guard (`server/team-roles-engine.js`)**: Lazily compiles a zero-dependency C# shim (`team-roles-guard.exe`) via the built-in Windows `csc.exe` to speed up `PreInvocation` and read-only `PreToolUse` hot paths while failing closed back to Python for sensitive paths and write operations.
- **Incremental SQLite Watermarks & Renderer Debouncing (`server/team-roles-aionui-adapter.js`, `server/live-activity-reader.js`, `server/live-activity/sidebar-status.js`, `server/live-events-hub.js`, `public/aionui-media-enhance.js`, `public/aionui-team-roles.js`)**: Uses `rowid` incremental watermark caches, SSE event coalescing/throttling, and shadow-DOM streaming debouncing to keep large AionUi histories responsive.
- **Leader `/compact` Safety & Rollup Deflation (`public/aionui-team-roles.js`, `server/live-activity-reader.js`)**: Detects Claude-family team leaders for `/compact` (avoiding `HTTP 422` leader reset loops with failure cooldowns and teammate-busy deferral) and deflates legacy database context rows polluted by multi-step billing rollups.
- **Optional ClaudeBridge 5G mTLS Remote Access (`server/aionui-remote-access.js`)**: Integrates with a ClaudeBridge host to provision 5-layer isolated `aion_ns` + zero-log Caddy mTLS access and dual `.p12` client certificates.
