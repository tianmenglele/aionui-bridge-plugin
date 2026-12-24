# AionUi Bridge Plugin

独立可发布的 **AionUi** 增强插件包，既可直接在 **ClaudeBridge（云桥台）** 的「模块」页面一键安装 / 更新 / 启停 / 卸载，也可独立运行在本地（无需 VPS / 无需安装 ClaudeBridge）。

## 功能清单

- **媒体与界面增强补丁**（`server/aionui-media-patch.js` + `public/aionui-media-enhance.js`）：内联音视频播放、多图画廊与灯箱放大、图片复制/下载、全渠道粘贴拖拽与纯图直发、原生中文右键菜单、发送快捷键与排队/直发偏好、Windows 路径兼容、快速退出重开防闪退修复。
- **团队角色、实时活动与效率看板**（`team-roles-engine.js`、`live-activity-reader.js`、`live-events-hub.js`、`public/aionui-team-roles.js`）：多 AI 团队分工勾选、全局规则、项目分组置顶、SSE 实时状态流（配 SQLite `rowid` 增量水位缓存与合并节流）、Windows 原生快速守卫（`team-roles-guard.exe`，敏感路径与写操作自动回退 Python）、队长 `/compact` 防 `HTTP 422` 保护、停用成员拦截、开工前会商与对话全文检索。
- **多池模型路由与额度挂件**（`model-routing-engine.js`、`public/aionui-quota-widget.js`）：四池额度感知、任务领域自动切档与动态反馈调节。
- **数据库安全瘦身与旁白追问**（`aionui-db-slim.js`、`side-question-engine.js`）：裁剪历史工具冗余与大 base64 图片，支持运行期间无损旁白提问。
- **可选 5G 安全远程访问**（`aionui-remote-access.js`）：挂载到 ClaudeBridge 宿主后可启用 5 层隔离 + mTLS 双向证书远程访问。

## 安装与使用

### 方式一：在 ClaudeBridge 中一键安装（推荐）

打开 ClaudeBridge「模块」页面，在「AionUi 增强插件」卡片点击 **一键安装插件**（支持本地目录或 GitHub Release）。

### 方式二：独立运行（无需 VPS）

```bash
node bin/plugin-server.js
# 默认监听 http://127.0.0.1:3091（仅限本机回环）
```

## 关于 `aion-extension.json`

当前 AionUi 上游 `AionHub spec v0` 仅原生支持 `contributes.acpAdapters`（stdio ACP 适配器注册）；渲染层增强、右键菜单、退出竞态修复与本地静态代理仍由本包的补丁器与 HTTP sidecar 提供。

## 自检与测试

```bash
npm run check
npm test
```

## 许可

[MIT](LICENSE)
