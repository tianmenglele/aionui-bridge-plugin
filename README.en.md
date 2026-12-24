# AionUi Bridge Plugin

Standalone enhancement plugin for **AionUi**. Install, update, toggle, or uninstall it directly from **ClaudeBridge** (`/modules`), or run it standalone locally without a VPS or ClaudeBridge.

## Included Features

- **Media & UI ASAR Patcher** (`server/aionui-media-patch.js` + `public/aionui-media-enhance.js`): inline audio/video playback, gallery & lightbox, image copy/download, universal paste/drag-drop, native Chinese context menu, composer shortcuts, Windows path fixes, and quit/relaunch race fix.
- **Team Roles, Live Activity & SSE Hub** (`team-roles-engine.js`, `live-activity-reader.js`, `live-events-hub.js`, `public/aionui-team-roles.js`): configurable multi-AI roles, global rules, project grouping, live SSE status stream (backed by SQLite `rowid` incremental watermark caches and coalescing), Windows native fast guard (`team-roles-guard.exe` with fail-closed Python fallback for sensitive paths and writes), leader `/compact` protection against `HTTP 422` reset loops, disabled-member blocking, and full-text dialog search.
- **Model Routing & Quota Widget** (`model-routing-engine.js`, `public/aionui-quota-widget.js`): four-pool quota awareness, domain-based tier routing, and feedback telemetry.
- **Safe DB Slimmer & Side-Question Interject** (`aionui-db-slim.js`, `side-question-engine.js`): prunes bloated tool-call blobs and enables non-disruptive side questions during active runs.
- **Optional 5G mTLS Remote Access** (`aionui-remote-access.js`): available when hosted inside ClaudeBridge with VPS SSH context.

## Usage

### Option 1: One-click install via ClaudeBridge (recommended)

Open `/modules` in ClaudeBridge and click **Install Plugin** in the **AionUi Bridge Plugin** card (supports local directory or GitHub Releases).

### Option 2: Standalone (no VPS required)

```bash
node bin/plugin-server.js
# Listens on http://127.0.0.1:3091 (loopback-only)
```

## Note on `aion-extension.json`

Upstream AionUi `AionHub spec v0` only exposes `contributes.acpAdapters` natively. Renderer injection, context menu, quit-relaunch fix, and local static proxying are provided by this package's patcher and HTTP sidecar.

## Verification

```bash
npm run check
npm test
```

## License

[MIT](LICENSE)
