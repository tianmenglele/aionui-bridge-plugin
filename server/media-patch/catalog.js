'use strict';
/**
 * Feature catalog and normalization helpers for AionUi ASAR patches.
 */

const PATCH_FEATURE_CATEGORIES = [
  { id: 'fix', labelZh: '缺陷与体验修复', descZh: '修补上游路径裂图、粘贴发图与右键菜单等基础体验问题' },
  { id: 'ui', labelZh: '媒体与界面美化', descZh: '音视频播放、画廊排版、侧栏项目置顶、团队顶栏与 Agents 管理增强' },
  { id: 'widget', labelZh: '云桥台挂件入口', descZh: '在 AionUi 内嵌云桥台实时额度与多端分工规则入口' },
];

const PATCH_FEATURE_CATALOG = [
  {
    id: 'mediaInlinePlayer',
    category: 'ui',
    labelZh: '视频/音频/附件内联播放',
    descZh: '对话与输入框内直接播放音视频（含 B 站式倍速菜单、暗黑适配与手机流式代理）',
    defaultEnabled: true,
  },
  {
    id: 'galleryLightbox',
    category: 'ui',
    labelZh: '图片画廊、表格排版与灯箱放大',
    descZh: 'Markdown 表格自适应宽度与正文排版美化、多图画廊、对比表及灯箱缩放',
    defaultEnabled: true,
  },
  {
    id: 'imageCopyDownload',
    category: 'ui',
    labelZh: '图片预览「复制 / 下载」按钮',
    descZh: '为 AionUi 原生大图预览工具栏补充一键复制图片和下载按钮',
    defaultEnabled: true,
  },
  {
    id: 'universalPaste',
    category: 'fix',
    labelZh: '全渠道图片/文件粘贴拖拽与纯图直发',
    descZh: '支持 QQ/微信/网页/本地图片与任意文件跨应用粘贴拖拽、服务端防跨域拉图、缩略图比例修正与纯图直发',
    defaultEnabled: true,
  },
  {
    id: 'contextMenu',
    category: 'fix',
    labelZh: '原生中文右键菜单',
    descZh: '为输入框与正文补齐撤销/重做/剪切/复制/粘贴/全选及图片复制等中文右键菜单',
    defaultEnabled: true,
  },
  {
    id: 'composerPrefs',
    category: 'fix',
    labelZh: '输入框发送快捷键与追问模式',
    descZh: '自定义 Enter / Ctrl+Enter 发送键，以及 AI 回复期间「排队发送 / 立即发送」偏好',
    defaultEnabled: true,
  },
  {
    id: 'quotaWidget',
    category: 'widget',
    labelZh: 'AI 额度状态挂件',
    descZh: '展示 Claude / Antigravity / Cursor / Codex 等实时额度，与 AionUi 可用 Agents 实时同步且后台零弹窗',
    defaultEnabled: true,
  },
  {
    id: 'pathCompat',
    category: 'fix',
    labelZh: 'Windows 路径兼容修复',
    descZh: '自动修正 /c:/ 与 \\\\?\\ 前缀导致的本机图片裂图问题',
    defaultEnabled: true,
  },
  {
    id: 'quitRelaunchFix',
    category: 'fix',
    labelZh: '快速退出与重开防闪退修复',
    descZh: '修复 Windows 关闭 AionUi 时后台卡顿 6 秒及期间重开触发闪退的竞态缺陷',
    defaultEnabled: true,
  },
  {
    id: 'compactTeamTabs',
    category: 'ui',
    labelZh: '团队顶栏极简图标模式',
    descZh: '隐藏团队顶栏成员长名字及改名/删除按钮，仅留 AI 品牌图标、皇冠与状态点，悬停浮卡查看分工',
    defaultEnabled: true,
  },
  {
    id: 'projectFolders',
    category: 'ui',
    labelZh: '侧栏项目目录、置顶列表与全文搜索',
    descZh: '项目文件夹分组、搜索栏下方置顶列表、侧栏去重、Ctrl+K 全文搜索与手机浏览器适配',
    defaultEnabled: true,
  },
  {
    id: 'agentConnectButtons',
    category: 'ui',
    labelZh: '官方 Agents 连接/断开与限流自动重连',
    descZh: '在官方列表加断开/重连，额度恢复后自动重连限流助手，并在团队「添加成员」弹窗中为离线助手提供一键重测',
    defaultEnabled: true,
  },
  {
    id: 'teamRolesPanel',
    category: 'widget',
    labelZh: 'AI 分工与规则勾选面板',
    descZh: '在 AionUi 内嵌纯中性分工、方案保存复用、按功能自动切模型与思考强度、实测动态自调及受保护文件勾选',
    defaultEnabled: true,
  },
  {
    id: 'efficiencyViz',
    category: 'ui',
    labelZh: '子代理徽章、对话体量与一键清上下文',
    descZh: '高亮折叠步骤中的内部子代理调用，在团队顶栏与悬停卡展示成员体量并支持无损一键清上下文',
    defaultEnabled: true,
  },
];

function normalizePatchFeatures(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const item of PATCH_FEATURE_CATALOG) {
    out[item.id] = typeof src[item.id] === 'boolean' ? src[item.id] : item.defaultEnabled;
  }
  return out;
}

module.exports = {
  PATCH_FEATURE_CATEGORIES,
  PATCH_FEATURE_CATALOG,
  normalizePatchFeatures,
};
