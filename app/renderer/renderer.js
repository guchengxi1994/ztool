import { initActivity } from './views/activity.js';
import { initSettings } from './views/settings.js';

const byId = (id) => document.getElementById(id);
const input = byId('input');
const runButton = byId('run');
const pluginList = byId('plugin-list');
const pluginContent = byId('plugin-content');
const views = ['command', 'plugins', 'plugin', 'activity', 'settings'];
const modeLabels = { llm: 'LLM', fallback: '离线匹配' };
let activeView = 'command';
let meta;
let busy = false;
let composing = false;
let openedPlugin;
const activity = initActivity();
const settings = initSettings(refreshStatus);

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function setView(view) {
  if (activeView === 'plugin' && view !== 'plugin') {
    pluginContent.replaceChildren();
    openedPlugin = null;
  }
  activeView = view;
  for (const name of views) {
    byId(`${name}-view`).hidden = name !== view;
    const nav = byId(`nav-${name}`);
    if (name === view || (name === 'command' && view === 'plugin')) nav?.setAttribute('aria-current', 'page');
    else nav?.removeAttribute('aria-current');
  }
  byId('enter-hint').hidden = view !== 'command';
  byId('escape-hint').textContent = view === 'command' ? '隐藏' : '返回';
  window.ztool.setView(view);
  if (view === 'command') input.focus({ preventScroll: true });
  if (view === 'plugin') byId('plugin-back').focus();
  if (view === 'activity') activity.load();
  if (view === 'settings') settings.load();
  if (view === 'command') fitCommand();
}

// 右键卡片 / 插件视图配置按钮：设置开独立窗口，不挤占插件列表
function openPluginSettings(plugin) {
  window.ztool.openPluginSettings({ name: plugin.name, generation: plugin.generation });
}

// 工作台高度跟随内容：无结果时上下 padding 对称，有结果时向下长高
function fitCommand() {
  requestAnimationFrame(() => {
    const cv = byId('command-view');
    if (!cv || activeView !== 'command') return;
    const delta = cv.scrollHeight - cv.clientHeight;
    window.ztool.fitCommand(document.documentElement.clientHeight + delta);
  });
}

async function refreshStatus() {
  const model = byId('model-status');
  try {
    meta = await window.ztool.status();
    if (openedPlugin && !meta.plugins.some((p) => p.generation === openedPlugin && p.state === 'ready')) {
      setView('command');
      showResult('error', '插件已更新、移除或停止，请从工作台重新打开。');
    }
    model.textContent = meta.llm ? meta.model : '离线关键词匹配';
    model.title = model.textContent;
    model.classList.toggle('connected', meta.llm);
    byId('tool-count').textContent = `${meta.plugins.length} 个插件 · ${meta.toolCount} 个工具`;
    const key = byId('shortcut-key');
    key.textContent = meta.shortcut;
    key.hidden = !meta.shortcut;
    byId('shortcut-label').textContent = meta.shortcut ? '唤起工作台' : '快捷键不可用';
    renderPlugins();
    if (activeView === 'command') fitCommand();
  } catch {
    model.textContent = '状态获取失败';
    pluginList.replaceChildren(node('p', 'muted', '暂时无法读取插件列表。'));
  }
}

function renderPlugins() {
  pluginList.replaceChildren();
  if (!meta.plugins.length) pluginList.append(node('p', 'muted', '暂无已加载的插件。'));
  for (const plugin of meta.plugins) {
    const card = node('button', 'plugin-card');
    card.type = 'button';
    card.dataset.plugin = plugin.name;
    card.title = plugin.description;
    const mark = node('span', 'plugin-icon');
    const glyph = { wallpaper: 'image', 'desktop-tidy': 'folder' }[plugin.name] || 'plugin';
    mark.append(icon(glyph));
    const ident = node('span', 'plugin-card-text');
    const kind = plugin.hasUI ? '独立界面' : 'MCP';
    ident.append(node('span', 'plugin-card-name', plugin.displayName), node('span', 'plugin-card-info', `${kind} · ${plugin.tools.length} 个工具`));
    if (plugin.state !== 'ready') {
      card.classList.add('unsupported');
      const labels = { unsupported: '当前平台不可用', disabled: '未启用', error: '加载失败', pending: '等待启用', 'configuration-required': '待配置' };
      ident.append(node('span', 'plugin-unsupported-badge', labels[plugin.state]));
    }
    card.append(mark, ident, icon('right'));
    card.addEventListener('click', () => openPlugin(plugin));
    card.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openPluginSettings(plugin);
    });
    pluginList.append(card);
  }
}

function openPlugin(plugin) {
  if (plugin.state === 'configuration-required') {
    showPluginConfig(plugin);
    return;
  }
  if (plugin.state !== 'ready') {
    showResult('error', plugin.error || (plugin.supported ? '可在插件模块右键启用此插件。' : '此插件不支持当前平台。'));
    return;
  }
  openedPlugin = plugin.generation;
  byId('plugin-title').textContent = plugin.displayName;
  byId('open-plugin-config').hidden = !plugin.configurable;
  byId('open-plugin-config').onclick = () => openPluginSettings(plugin);
  pluginContent.replaceChildren();
  if (plugin.uiUrl) {
    const webview = document.createElement('webview');
    webview.setAttribute('aria-label', plugin.displayName);
    webview.setAttribute('partition', 'ztool-plugin-' + plugin.name);
    webview.src = plugin.uiUrl;
    webview.addEventListener('did-fail-load', (event) => {
      if (event.isMainFrame && event.errorCode !== -3 && webview.isConnected) {
        pluginContent.replaceChildren(node('p', 'plugin-details', '插件界面加载失败，请返回后重试。'));
      }
    });
    pluginContent.append(webview);
  } else {
    renderToolList(plugin);
  }
  setView('plugin');
}

function showPluginConfig(plugin) {
  openPluginSettings(plugin);
}

function renderToolList(plugin) {
  const details = node('div', 'plugin-details');
  details.append(node('p', 'muted', plugin.description), node('h2', '', 'MCP 工具'));
  if (!plugin.tools.length) details.append(node('p', 'muted', '此插件暂未提供工具。'));
  for (const tool of plugin.tools) {
    const entry = node('div', 'tool-entry');
    entry.append(node('code', '', tool.name), node('p', '', tool.description));
    details.append(entry);
  }
  const command = node('button', 'button primary', '在工作台输入指令');
  command.type = 'button';
  command.addEventListener('click', () => {
    input.value = plugin.name === 'desktop-tidy' ? '预演一下整理桌面' : `${plugin.displayName} `;
    syncSubmit();
    setView('command');
    input.setSelectionRange(input.value.length, input.value.length);
  });
  details.append(command);
  pluginContent.append(details);
}

function showResult(status, text = '', via = '') {
  const labels = { running: '执行中…', success: '执行完成', error: '执行失败' };
  const result = byId('result');
  result.hidden = false;
  result.dataset.status = status;
  byId('result-status').textContent = labels[status];
  byId('result-source').textContent = modeLabels[via] || '';
  byId('result-text').textContent = text;
  fitCommand();
}

function syncSubmit() {
  runButton.disabled = busy || !input.value.trim();
}

async function submit(event) {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || busy || composing) return;
  const direct = meta?.plugins.find((plugin) => (plugin.uiUrl || plugin.state === 'configuration-required') &&
    [plugin.displayName, plugin.name, plugin.dirName].some((value) => value.toLowerCase() === text.toLowerCase()));
  if (direct) {
    input.value = '';
    syncSubmit();
    openPlugin(direct);
    return;
  }

  busy = true;
  syncSubmit();
  showResult('running');
  try {
    const result = await window.ztool.run(text);
    showResult(result.ok ? 'success' : 'error', result.text, result.via);
  } catch {
    showResult('error', '工作台暂时无法执行指令。');
  } finally {
    busy = false;
    syncSubmit();
    if (activeView === 'activity') activity.load();
  }
}

byId('command-form').addEventListener('submit', submit);
input.addEventListener('input', syncSubmit);
input.addEventListener('compositionstart', () => { composing = true; });
input.addEventListener('compositionend', () => { composing = false; });
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault();
});
byId('hide').addEventListener('click', () => window.ztool.hide());
byId('plugin-back').addEventListener('click', () => setView('command'));
for (const name of ['command', 'plugins', 'activity', 'settings']) {
  byId(`nav-${name}`).addEventListener('click', () => {
    if (name !== activeView) setView(name);
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.isComposing) return;
  event.preventDefault();
  if (activeView === 'command') window.ztool.hide();
  else setView('command');
});
window.ztool.onShown(() => {
  if (activeView === 'command') input.focus({ preventScroll: true });
  if (activeView === 'activity') activity.load();
  refreshStatus();
});
window.ztool.onExitPluginUI((generation) => {
  if (openedPlugin === generation) setView('command');
});
window.ztool.onStatusChanged(async () => {
  await refreshStatus();
  if (activeView === 'activity') activity.load();
});
window.ztool.onOpenView((view) => {
  if (views.includes(view)) setView(view);
});
window.ztool.onOpenPluginUI(async (name) => {
  if (!meta) await refreshStatus();
  const plugin = meta?.plugins.find((item) => item.uiUrl && (item.dirName === name || item.name === name));
  if (plugin) openPlugin(plugin);
});

refreshStatus();
input.focus();
