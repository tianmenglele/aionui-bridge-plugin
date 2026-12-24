<div align="center">

<img src="docs/assets/hero-banner-v10.png" alt="AionUi Bridge Plugin 顶部主视觉" width="100%" />

<br/><br/>

[![CI](https://github.com/tianmenglele/aionui-bridge-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/tianmenglele/aionui-bridge-plugin/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-8B5CF6?style=flat-square)](package.json)
[![Bundled in ClaudeBridge](https://img.shields.io/badge/ClaudeBridge-默认内置-10B981?style=flat-square)](https://github.com/tianmenglele/ClaudeBridge)
[![License: MIT](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](LICENSE)

**简体中文** · [English](README.en.md) · [双模式架构](#一图看懂双模式运行架构) · [14 项增强补丁](#14-项自由勾选增强补丁全景) · [实测性能](#实测性能与原生守卫) · [快速开始](#快速开始) · [安全边界](#安全边界与自检)

</div>

---

**AionUi Bridge Plugin** 是面向 **[AionUi](https://github.com/iOfficeAI/AionUi)** 的**零第三方依赖**全能增强引擎。它**已默认内置于 [ClaudeBridge（云桥台）](https://github.com/tianmenglele/ClaudeBridge)**（开箱即用，无需另装），也支持脱离 VPS 与云桥台、以纯本机回环服务（`127.0.0.1:3091`）**独立运行**。

---

## 一图看懂双模式运行架构

<div align="center">
  <img src="docs/assets/architecture-v10.png" alt="AionUi Bridge Plugin 双模式架构全景图" width="100%" />
</div>

| 运行形态 | 适用人群 | 启用方式 | 解锁能力 |
|:--|:--|:--|:--|
| **内置于 ClaudeBridge**（推荐） | 同时使用 VPS Claude 与 AionUi | 下载/克隆 ClaudeBridge 即自带 | 全部 14 项补丁 + 多 AI 隐私协同 + **5G mTLS 远程** |
| **纯本机独立运行** | 只在本地用 AionUi（无需 VPS） | `node bin/plugin-server.js` | 全部 14 项补丁 + 团队分工 + 原生快守卫 + SSE 看板 + DB 瘦身 |

---

## 14 项自由勾选增强补丁全景

通过构建期 `app.asar` 条件注入与运行期开关控制（独立保存于 `ui-prefs.json`），支持随时全选、仅修复与媒体、全不选或一键还原原版 AionUi。

| 分组 | 包含补丁 | 解决什么痛点 |
|:--|:--|:--|
| **缺陷与体验修复**（5 项） | 全渠道图片/文件粘贴拖拽与纯图直发、原生中文右键菜单、输入框发送快捷键与追问模式、Windows `/c:/` 与 `\\?\` 路径兼容、快速退出与重开防闪退修复 | 告别跨应用粘贴丢图、裂图、后台卡顿 6 秒与重开竞态闪退 |
| **媒体与界面美化**（7 项） | 内联音视频播放（含 B 站式 `0.5x–2.0x` 垂直倍速菜单）、图片画廊/表格排版与灯箱、图片预览一键复制/下载、团队顶栏极简图标模式、侧栏项目目录/置顶列表与 `Ctrl+K` 全文搜索、官方 Agents 连接/断开与限流自动重连、子代理/任务实时进度与效率呈现 | 大视频流畅播、表格排版清爽、长会话与多团队管理一目了然 |
| **云桥台挂件入口**（2 项） | 多 AI 实时额度状态挂件（Claude / Antigravity / Cursor / Codex）、AI 分工与受保护规则勾选面板 | 实时盯额度防超限，可视化管理分工、模型路由与规则红线 |

> **4 层抗更新自愈机制**：`inspectAsarPatchState` 精确指纹检测 → 跨版本 ESM/CJS 自动降级 → 10 秒轮询看门狗 → Windows 开机计划任务 `AionUi-Patch-Guard`（`scripts/ensure-aionui-patch.ps1`）。

---

## 实测性能与原生守卫

<div align="center">
  <img src="docs/assets/perf-benchmark-v10.png" alt="AionUi Bridge Plugin 实测性能对比图" width="100%" />
</div>

基于 **273.9 MB** 真实 AionUi SQLite 数据库与 Windows 本机 7 次采样中位数**实测**：

| 指标 | 优化前 | 优化后 | 关键机制 |
|:--|:--|:--|:--|
| 效能统计读取 | `2,829.9 ms` | **`0.21 ms`**（热缓存） | SQLite `rowid` 增量水位缓存，告别全表反复扫描 |
| 长对话活动读取（29.7k 行） | `196.8 ms` | **`0.41 ms`** | `rowid` 增量游标 + 按需补查工具总数 |
| 侧栏全队状态 | `91.1 ms` | **`0.37 ms`** | 邮箱 O(1) 水位 + 单轮会话快照复用 |
| 钩子二次唤醒 | `87.4 ms`（Python） | **`57.1 ms`**（原生 `.exe`） | Windows 系统 `csc.exe` 零依赖编译 `team-roles-guard.exe`，敏感路径与写操作 fail-closed 回退 Python |
| 上下文虚高与 422 报错 | `99%` / `135.5 万`误报、每 5 秒循环报 `422` | **真实窗口折算 + `/compact` 冷却** | 旧库 `_meta.cached_read_tokens` 自动折算；识别 Claude 队长走 `/compact` 且队友运行中暂缓压缩 |

---

## 快速开始

### 方式一：通过 ClaudeBridge 开箱使用（推荐）

直接下载或克隆 **[ClaudeBridge（云桥台）](https://github.com/tianmenglele/ClaudeBridge)**，本插件的全部 38 个运行文件已内置于其 `plugins/aionui-bridge-plugin/` 目录，打开工作台 `/modules` 即可直接使用。

### 方式二：纯本机独立运行（无需 VPS）

```bash
git clone https://github.com/tianmenglele/aionui-bridge-plugin.git
cd aionui-bridge-plugin
node bin/plugin-server.js
# 默认仅监听本机回环：http://127.0.0.1:3091
```

### 关于 `aion-extension.json`

当前 AionUi 上游 `AionHub spec v0` 仅原生开放 `contributes.acpAdapters`（stdio ACP 适配器注册）；渲染层增强、中文右键菜单、退出竞态修复与本地静态代理仍由本包的 ASAR 补丁器与回环 HTTP sidecar 提供。

---

## 核心模块目录速查

| 路径 | 职责说明 |
|:--|:--|
| `index.js` / `server/host-bridge.js` | 统一插件入口与宿主适配层（兼容 ClaudeBridge 挂载与独立 sidecar） |
| `bin/plugin-server.js` / `bin/acp-stdio-proxy-entry.js` | 纯本机 `127.0.0.1:3091` HTTP sidecar 与 ACP stdio 入口 |
| `server/aionui-media-patch.js` + `server/media-patch/` | 14 项功能目录、ASAR 原子读写与 4 层抗更新补丁器 |
| `server/team-roles-engine.js` + `server/team-roles/` | 多 AI 团队分工、全局规则、开工前会商与 Windows 原生快速守卫编译 |
| `server/live-activity-reader.js` + `server/live-events-hub.js` | SQLite `rowid` 增量活动读取、旧库累加用量折算与 SSE 合并节流总线 |
| `server/model-routing-engine.js` | 四池额度感知、任务领域自动切档与回执反馈自校准 |
| `server/side-question-engine.js` + `server/aionui-db-slim.js` | 运行中无损旁白插话与历史大块冗余安全瘦身（含独立 worker） |
| `server/aionui-remote-access.js` | 挂载到 ClaudeBridge 时可选启用 5 层内核隔离 `aion_ns` + 零日志 Caddy mTLS |
| `public/` | 渲染层注入脚本（媒体增强、团队分工与看板、额度胶囊、规则勾选弹窗） |

---

## 安全边界与自检

- **严格本机回环**：独立模式仅监听 `127.0.0.1:3091`；受保护凭据路径（如 `~/.claude`）严禁读写，敏感操作 fail-closed 回退 Python 完整校验。
- **零第三方运行时依赖**：`package.json` 的 `dependencies` 为空，仅依赖 Node.js `>=22.13.0` 内置模块（含原生 `node:sqlite`）。
- **自动化回归**：

```bash
npm run check          # 递归扫描全部 36 个 JS 文件语法
npm test               # 6 套隔离临时目录测试（独立 HTTP、额度挂件、瘦身、旁白、SSE、活动与折算）
npm pack --dry-run     # 校验 38 个干净运行时发布文件（不含测试与文档大图）
```

## 许可

[MIT](LICENSE) · 安全披露与报告策略见 [SECURITY.md](SECURITY.md) · 变更记录见 [CHANGELOG.md](CHANGELOG.md)
