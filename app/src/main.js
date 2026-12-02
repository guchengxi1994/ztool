import {
  app, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, globalShortcut,
  ipcMain, Tray, Menu, nativeImage, nativeTheme, safeStorage, screen, session, shell,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ActivityStore } from './lib/activity.js';
import { ConfigStore } from './lib/config.js';
import { CommandRunner } from './lib/execution.js';
import { PluginHost, pluginFile } from './lib/mcp-host.js';
import { PluginConfigStore } from './lib/plugin-config.js';
import fsPaths from './lib/fs-paths.cjs';
import { PermissionStore, scopeLabel, scopeDetail } from './lib/permissions.js';
import { requestCompletion, Router } from './lib/router.js';

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(srcDir, '../..');
const pluginPreload = path.join(srcDir, 'plugin-preload.cjs');
const sizes = { command: [760, 240], plugins: [880, 680], plugin: [880, 680], activity: [820, 620], settings: [760, 650] };

let win;
let tray;
let ready;
let host; // 模块级：平台能力函数（快捷键/原生窗口/来源校验）需要访问
let perms; // PermissionStore，bootstrap 中初始化
let activity; // ActivityStore，模块级供 consent 审计使用
/** 已注册的插件快捷键：dirName -> [accelerator]，重载时先解注册 */
const pluginAccelerators = new Map();
let activeShortcut;
let activeView = 'command';
let stopping = false;
/** 插件原生窗口（overlay/pin）：webContents.id -> { dirName, win } */
const pluginWindows = new Map();
const pluginWebviews = new Map();
const execFileAsync = promisify(execFile);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  bootstrap().catch((err) => {
    console.error('[main] 启动失败:', err);
    app.exit(1);
  });
}

// 枚举可见顶层窗口矩形（跳过本进程），供截屏遮罩"单击选窗口"
const LIST_WINDOWS_SCRIPT = `
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WinEnum {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
$skip = [uint32]$env:SKIP_PID
$list = New-Object System.Collections.ArrayList
$cb = [WinEnum+EnumProc]{
  param($h, $l)
  $pid2 = [uint32]0
  [WinEnum]::GetWindowThreadProcessId($h, [ref]$pid2) | Out-Null
  if ($pid2 -eq $skip) { return $true }
  if (-not [WinEnum]::IsWindowVisible($h)) { return $true }
  $r = New-Object WinEnum+RECT
  if ([WinEnum]::GetWindowRect($h, [ref]$r)) {
    $w = $r.Right - $r.Left; $h2 = $r.Bottom - $r.Top
    if ($w -gt 40 -and $h2 -gt 40) {
      [void]$list.Add(@{ x = $r.Left; y = $r.Top; w = $w; h = $h2 })
    }
  }
  return $true
}
[WinEnum]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
ConvertTo-Json @($list) -Compress
`;

function notifyStatus() {
  if (win && !win.isDestroyed()) win.webContents.send('ztool:status-changed');
}

function permissionAudit(plugin, action, detail, allow) {
  activity.record({
    kind: 'system', source: 'permission', title: action + ' · ' + plugin.manifest.name,
    detail, status: allow ? 'success' : 'error',
  });
}

let consentQueue = Promise.resolve();
let permissionQueue = Promise.resolve();

function serializePermission(task) {
  const result = permissionQueue.then(task);
  permissionQueue = result.catch(() => {});
  return result;
}

function consentDialog(options) {
  const result = consentQueue.then(() => dialog.showMessageBox({
    type: 'question', buttons: ['允许', '拒绝'], defaultId: 1, cancelId: 1, ...options,
  }));
  consentQueue = result.catch(() => {});
  return result;
}

function activePlugin(plugin) {
  return Boolean(!stopping && plugin?.state === 'ready' && host.unchanged(plugin));
}

function pluginSession(plugin) {
  if (plugin.session) return plugin.session;
  const instance = session.fromPartition('ztool-plugin-' + plugin.manifest.name, { cache: false });
  instance.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  instance.setPermissionCheckHandler(() => false);
  instance.webRequest.onBeforeRequest((details, callback) => {
    let cancel = !activePlugin(plugin);
    if (!cancel && details.url.startsWith('file:')) {
      try {
        cancel = !fsPaths.allowedPath(fileURLToPath(details.url), [plugin.dir]);
      } catch {
        cancel = true;
      }
    }
    callback({ cancel });
  });
  plugin.session = instance;
  return instance;
}

function denied(text) { return { ok: false, text }; }

function labelFor(plugin) { return plugin.manifest.displayName || plugin.manifest.name; }

let grantDir;

function snapshotFile(plugin) {
  return path.join(grantDir, plugin.manifest.name + '-' + plugin.generation + '.json');
}

async function syncSnapshot(plugin) {
  const file = snapshotFile(plugin);
  try {
    await fs.writeFile(file + '.tmp', JSON.stringify(perms.fsGrantsFor(plugin.manifest.name, plugin.manifest)), { mode: 0o600 });
    await fs.rename(file + '.tmp', file);
  } catch (err) {
    await fs.rm(file, { force: true });
    throw err;
  }
}

async function disclosure(plugin) {
  const { manifest } = plugin;
  if (stopping) return false;
  if (!perms.needsConsent(manifest)) return perms.enabled(manifest);
  const lines = manifest.permissions.map((scope) => '• ' + scopeLabel(scope) + '：' + scopeDetail(scope));
  const decision = await consentDialog({
    title: '插件安装披露',
    message: '启用「' + labelFor(plugin) + '」？',
    detail: '目录：' + plugin.dirName + (manifest.version ? ' · 版本 ' + manifest.version : '') + '\n\n' +
      (lines.join('\n') || '插件未声明平台或文件夹权限。') + '\n\n启用后，插件首次使用已声明的能力时会单独请求授权。',
  });
  return serializePermission(async () => {
    if (stopping || !host.unchanged(plugin)) return false;
    const allow = decision.response === 0;
    await perms.disclose(manifest, allow);
    permissionAudit(plugin, '插件安装披露', lines.join('\n'), allow);
    return allow;
  });
}

async function requireScopes(plugin, scopes, valid = () => true) {
  const { manifest } = plugin;
  const usable = () => activePlugin(plugin) && valid() && perms.enabled(manifest);
  if (!usable()) return denied('插件已禁用、更新或移除。');
  const unique = [...new Set(scopes)];
  const forbidden = () => unique.find((scope) => !manifest.permissions.includes(scope) ||
    perms.current(manifest)?.scopes?.[scope] === false);
  const deniedScope = forbidden();
  if (deniedScope) {
    permissionAudit(plugin, '权限调用拒绝', deniedScope, false);
    return denied('插件未获得权限「' + scopeLabel(deniedScope) + '」，可在设置中修改。');
  }
  if (unique.every((scope) => perms.scopeAllowed(manifest.name, scope, manifest))) return { ok: true };

  // 排队时重查。多个并发调用只会为同一个未决权限显示一次对话框。
  const request = consentQueue.then(async () => {
    if (!usable()) return denied('插件已禁用、更新或移除。');
    if (forbidden()) return denied('插件权限已拒绝。');
    const missing = unique.filter((scope) => !perms.scopeAllowed(manifest.name, scope, manifest));
    if (!missing.length) return { ok: true };
    const { response } = await dialog.showMessageBox({
      type: 'question', buttons: ['允许', '拒绝'], defaultId: 1, cancelId: 1,
      title: '插件权限申请',
      message: '允许「' + labelFor(plugin) + '」使用以下能力？',
      detail: missing.map((scope) => '• ' + scopeLabel(scope) + '：' + scopeDetail(scope)).join('\n'),
    });
    return serializePermission(async () => {
      if (!usable() || forbidden() || missing.some((scope) => Object.hasOwn(perms.current(manifest)?.scopes || {}, scope))) {
        return denied('插件权限已变更，请重试。');
      }
      const allow = response === 0;
      if (!(await perms.setScopes(manifest, missing, allow))) return denied('插件权限已变更。');
      await syncSnapshot(plugin);
      permissionAudit(plugin, '插件权限申请', missing.join('\n'), allow);
      notifyStatus();
      return allow && usable() ? { ok: true } : denied('插件权限已拒绝。');
    });
  });
  consentQueue = request.catch(() => {});
  return request;
}

function pluginForSender(event) {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null;
  const entry = pluginWindows.get(event.sender.id) || pluginWebviews.get(event.sender.id);
  if (!entry || event.senderFrame.url !== entry.url || !activePlugin(entry.plugin)) return null;
  return entry.plugin;
}

function broker(event, scopes, action) {
  const plugin = pluginForSender(event);
  if (!plugin) return denied('无法验证插件来源。');
  const valid = () => pluginForSender(event) === plugin;
  return requireScopes(plugin, scopes, valid).then((result) => (
    result.ok && valid() ? action(plugin, valid) : denied(result.text || '插件界面已关闭。')
  )).catch((err) => denied(err.message));
}

function closePluginSurfaces(plugin) {
  for (const [id, entry] of pluginWindows) {
    if (entry.plugin !== plugin) continue;
    pluginWindows.delete(id);
    if (!entry.win.isDestroyed()) entry.win.destroy();
  }
  for (const [id, entry] of pluginWebviews) {
    if (entry.plugin !== plugin) continue;
    pluginWebviews.delete(id);
    if (win && !win.isDestroyed()) win.webContents.send('ztool:exit-plugin-ui', plugin.generation);
  }
}

async function unloadPlugin(plugin) {
  for (const accelerator of pluginAccelerators.get(plugin.dirName) || []) globalShortcut.unregister(accelerator);
  pluginAccelerators.delete(plugin.dirName);
  closePluginSurfaces(plugin);
  await fs.rm(snapshotFile(plugin), { force: true }).catch(console.error);
}
/** 打开通用插件原生窗口：overlay=全屏遮罩，pin=小置顶窗 */
async function openPluginWindow(plugin, relUrl, mode = 'overlay', valid = () => true) {
  if (!activePlugin(plugin) || !['overlay', 'pin'].includes(mode)) return denied('插件窗口不可用。');
  let file;
  try {
    file = await pluginFile(plugin.dir, relUrl);
  } catch (err) {
    return denied(err.message);
  }
  const relative = path.relative(await fs.realpath(plugin.dir), file);
  const additional = Object.entries(plugin.manifest.window_permissions || {}).flatMap(([entry, scopes]) => (
    path.relative(path.resolve(plugin.dir, entry), path.resolve(plugin.dir, relative)) === '' ? scopes : []
  ));
  const result = await requireScopes(plugin, ['window:open', ...additional], valid);
  if (!result.ok) return result;
  if (!activePlugin(plugin) || !valid()) return denied('插件已更新或移除。');
  const url = pathToFileURL(file).href;

  let bounds;
  if (mode === 'overlay') {
    const all = screen.getAllDisplays().map((d) => d.bounds);
    const x = Math.min(...all.map((b) => b.x));
    const y = Math.min(...all.map((b) => b.y));
    const x2 = Math.max(...all.map((b) => b.x + b.width));
    const y2 = Math.max(...all.map((b) => b.y + b.height));
    bounds = { x, y, width: x2 - x, height: y2 - y };
  } else {
    bounds = { width: 480, height: 360 };
  }
  const w = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: mode !== 'overlay',
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: pluginPreload, contextIsolation: true,
      nodeIntegration: false, sandbox: true, session: pluginSession(plugin),
    },
  });
  w.setAlwaysOnTop(true, 'screen-saver');
  protectPluginContents(w.webContents);
  const id = w.webContents.id;
  pluginWindows.set(id, { plugin, url, win: w });
  w.on('closed', () => pluginWindows.delete(id));
  w.loadURL(url).then(() => {
    if (w.isDestroyed() || !activePlugin(plugin)) return;
    w.show();
    w.moveTop();
    w.focus();
    // 后台进程抢焦点可能被 Windows 前台锁拒绝，兜底同 launcher
    if (!w.isFocused()) {
      w.minimize();
      w.restore();
      w.focus();
    }
  }).catch((err) => {
    console.error('[main] 插件窗口加载失败:', err.message);
    if (!w.isDestroyed()) w.destroy();
  });
  return { ok: true };
}

/** 插件派生快捷键：plugin.json shortcuts -> 全局热键 -> tool / window / ui */
function registerPluginShortcuts() {
  for (const plugin of host.plugins.values()) {
    if (!activePlugin(plugin) || pluginAccelerators.has(plugin.dirName)) continue;
    const registered = [];
    pluginAccelerators.set(plugin.dirName, registered);
    for (const sc of plugin.manifest.shortcuts || []) {
      if (!sc?.accelerator || !sc?.action) continue;
      const fire = () => {
        const a = sc.action;
        if (!activePlugin(plugin)) return;
        if (a.window) openPluginWindow(plugin, a.window, a.mode || 'overlay').catch(console.error);
        else if (a.tool) host.callToolByDir(plugin.dirName, a.tool, a.args, { source: 'shortcut' });
        else if (a.ui) {
          showWindow();
          win?.webContents.send('ztool:open-plugin-ui', plugin.dirName);
        }
      };
      const candidates = [sc.accelerator, ...(Array.isArray(sc.fallbacks) ? sc.fallbacks : [])];
      const used = candidates.find((acc) => {
        try { return typeof acc === 'string' && globalShortcut.register(acc, fire); }
        catch { return false; }
      });
      if (!used) {
        console.warn(`[main] 插件快捷键全被占用: ${plugin.dirName} ${candidates.join('/')}`);
      } else {
        console.log(`[main] 插件快捷键: ${used} -> ${plugin.dirName}`);
        registered.push(used);
      }
    }
  }
}

function protectPluginContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', (event) => event.preventDefault());
}

function imageBytes(value) {
  if (typeof value !== 'string' || !value.startsWith('data:image/png;base64,') || value.length > 45 * 1024 * 1024) {
    throw new Error('需要有效的 PNG 图片。');
  }
  const bytes = Buffer.from(value.slice('data:image/png;base64,'.length), 'base64');
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('需要有效的 PNG 图片。');
  return bytes;
}

async function bootstrap() {
  await app.whenReady();
  nativeTheme.themeSource = 'light';
  const userData = app.getPath('userData');
  const config = new ConfigStore(rootDir, userData, safeStorage);
  await config.init();
  const pluginConfigs = new PluginConfigStore(path.join(userData, 'plugin-config'), safeStorage);
  perms = new PermissionStore(path.join(userData, 'permissions.json'));
  await perms.load();
  activity = new ActivityStore(userData);
  // 每次启动使用自己的快照目录，旧进程不会读取新插件实例的授权。
  grantDir = await fs.mkdtemp(path.join(userData, 'fs-grants-'));
  const pluginsDir = path.join(rootDir, 'plugins');
  await fs.mkdir(pluginsDir, { recursive: true });
  host = new PluginHost({
    pluginsDir,
    onEvent: ({ title, detail = '', ...event }) => activity.record({
      ...event, title: config.redact(title), detail: config.redact(detail),
    }),
    onDirective: (directive, plugin) => {
      if (directive?.openWindow) return openPluginWindow(plugin, directive.openWindow.url, directive.openWindow.mode);
    },
    onUnload: unloadPlugin,
    onChange: () => {
      registerPluginShortcuts();
      notifyStatus();
    },
    canStart: async (plugin) => {
      if (!(await disclosure(plugin))) {
        plugin.state = 'disabled';
        return false;
      }
      await syncSnapshot(plugin);
      return true;
    },
    gate: async (plugin, scopes, context) => {
      // 壁纸可读取系统图片目录，也可使用用户通过目录选择器授权的自定义文件夹。
      const requested = context.tool === 'list_images' && plugin.manifest.name === 'wallpaper' && context.args?.folder
        ? scopes.filter((scope) => scope !== 'fs:read:pictures')
        : scopes;
      const result = await requireScopes(plugin, requested);
      return result.ok ? null : result.text;
    },
    guardPath: path.join(srcDir, 'lib', 'fs-guard.cjs'),
    grantFileFor: snapshotFile,
    runtimeConfig: (manifest) => pluginConfigs.runtime(manifest.name, manifest.config),
    // 插件 server 内 agent 的模型通道：MCP ztool/complete 请求回主进程补全
    completeBridge: async (plugin, params) => {
      if (!perms.scopeAllowed(plugin.manifest.name, 'llm:complete', plugin.manifest)) {
        throw new Error('插件未获得权限「调用模型」，请在 设置 → 插件权限 中授权');
      }
      const { baseUrl, apiKey, model, useLLM } = config.effective();
      if (!useLLM) throw new Error('未配置 LLM：请在 设置 → LLM 设置 中配置后重试');
      const message = await requestCompletion({ baseUrl, apiKey, model }, params, 180_000);
      return { message };
    },
  });
  const router = new Router({ host, getConfig: () => config.effective() });
  const runner = new CommandRunner({ router, activity, redact: (value) => config.redact(value) });
  ready = Promise.resolve();
  handleLauncher('run', async (text) => {
    await ready;
    return runner.run(text);
  });
  handleLauncher('status', async () => {
    await ready;
    const { useLLM, model } = config.effective();
    return {
      llm: useLLM, model, shortcut: activeShortcut, toolCount: host.getTools().length,
      platform: process.platform,
      plugins: host.getPlugins(),
    };
  });
  handleLauncher('settings', () => config.settings());
  let savingSettings = Promise.resolve();
  handleLauncher('save-settings', (values) => {
    const save = savingSettings.then(() => saveSettings(values));
    savingSettings = save.catch(() => {});
    return save;
  });
  async function saveSettings(values) {
    try {
      const settings = await config.save(values);
      activity.record({ kind: 'system', title: 'LLM 设置已更新' });
      return { ok: true, settings };
    } catch (err) {
      return { ok: false, text: config.redact(err.message) };
    }
  }
  handleLauncher('test-settings', async (values) => {
    try {
      const preview = config.preview(values);
      await requestCompletion(preview, { messages: [{ role: 'user', content: 'Reply with OK.' }] }, 15_000);
      return { ok: true, text: '连接成功，模型已响应。' };
    } catch (err) {
      return { ok: false, text: config.redact(err.message) };
    }
  });
  handleLauncher('activity', (options) => activity.list(options));
  handleLauncher('plugin-config', async ({ name, generation } = {}) => {
    const plugin = host.plugins.get(name);
    if (!plugin?.manifest.config || plugin.generation !== generation || !host.unchanged(plugin)) {
      return denied('插件已更新或移除，请刷新设置。');
    }
    try {
      const spec = plugin.manifest.config;
      const form = await pluginConfigs.describe(name, spec);
      if (!host.unchanged(plugin)) return denied('插件已变更，请刷新设置。');
      return { ok: true, ...form };
    } catch (err) {
      return denied(err.message);
    }
  });
  handleLauncher('save-plugin-config', async ({ name, generation, changes } = {}) => {
    try {
      const updated = await host.saveConfiguration(name, generation, async (manifest) => {
        await pluginConfigs.save(name, manifest.config, changes);
        activity.record({ kind: 'system', title: `插件配置已保存 · ${name}` });
      });
      return { ok: true, state: updated?.state, error: updated?.error };
    } catch (err) {
      return denied(err.message);
    }
  });
  handleLauncher('permissions', () => ({
    plugins: host.getPlugins().map((p) => {
      const { manifest } = host.getByDir(p.dirName);
      const record = perms.current(manifest);
      const keys = [...new Set([...p.permissions, ...Object.keys(record?.scopes || {})])];
      return {
        ...p, record,
        permissions: keys,
        scopeInfo: Object.fromEntries(keys.map((scope) => [scope, {
          label: scopeLabel(scope), detail: scopeDetail(scope),
          granted: perms.scopeAllowed(p.name, scope, manifest),
          requested: Object.hasOwn(record?.scopes || {}, scope),
        }])),
      };
    }),
  }));
  handleLauncher('permission-decide', async (payload) => {
    const { name, allow, scope, generation } = payload || {};
    const plugin = host.plugins.get(name);
    if (!plugin || plugin.generation !== generation || typeof allow !== 'boolean') return denied('插件已变更，请刷新设置。');
    if (plugin.state === 'unsupported') return denied('插件不支持当前平台。');
    let restart = false;
    try {
      const result = await serializePermission(async () => {
        if (!host.unchanged(plugin)) return denied('插件已变更，请刷新设置。');
        const { manifest } = plugin;
        if (scope) {
          if (!(await perms.setScope(name, scope, allow, manifest))) return denied('该权限不可修改。');
        } else {
          if (allow) await perms.decide(name, manifest, true);
          else await perms.disclose(manifest, false);
          restart = allow && !activePlugin(plugin);
        }
        permissionAudit(plugin, '插件权限变更', (scope || '全部权限') + (allow ? '：允许' : '：拒绝'), allow);
        if (!allow) restart = !scope || plugin.state === 'ready';
        if (plugin.state === 'ready') await syncSnapshot(plugin);
        return { ok: true };
      });
      if (restart && host.getByDir(plugin.dirName) === plugin) await host.reload([plugin.dirName]);
      notifyStatus();
      return result;
    } catch (err) {
      notifyStatus();
      return denied(err.message);
    }
  });
  handleLauncher('open-plugins-folder', () => shell.openPath(pluginsDir));
  handleLauncher('hide', () => win?.hide());
  // 工作台高度自适应内容（无结果时上下 padding 对称）
  handleLauncher('command-height', (height) => {
    if (activeView !== 'command' || !win) return;
    const pos = win.getPosition();
    const [w] = sizes.command;
    win.setBounds({ x: pos[0], y: pos[1], width: w, height: Math.min(Math.max(Math.round(height), 180), 640) });
  });
  ipcMain.handle('ztool:open-plugin-settings', (event, payload) => {
    if (event.sender !== win?.webContents) return { ok: false, text: '无法验证来源。' };
    openSettingsWindow(payload?.name);
    return { ok: true };
  });
  ipcMain.on('ztool:close-settings', (event) => {
    if (event.sender === settingsWin?.webContents) settingsWin.close();
  });
  handleLauncher('view', (view) => {
    if (!Object.hasOwn(sizes, view)) return;
    activeView = view;
    resizeWindow();
  });

  ipcMain.handle('ztool-plugin:call', (event, payload) => {
    const plugin = pluginForSender(event);
    if (!plugin) return denied('无法验证插件来源。');
    return host.callToolByDir(plugin.dirName, payload?.tool, payload?.args);
  });
  ipcMain.on('ztool-plugin:close', (event) => {
    const plugin = pluginForSender(event);
    if (plugin && pluginWebviews.has(event.sender.id)) win.webContents.send('ztool:exit-plugin-ui', plugin.generation);
  });

  ipcMain.handle('ztool-plugin:open-window', (event, payload) => {
    const plugin = pluginForSender(event);
    return openPluginWindow(plugin, payload?.url, payload?.mode, () => pluginForSender(event) === plugin)
      .catch((err) => denied(err.message));
  });
  // 插件 LLM 补全：密钥留在主进程，插件只拿 messages/tools 进、message 出
  ipcMain.handle('ztool-plugin:complete', (event, payload) => broker(event, ['llm:complete'], async () => {
    const { baseUrl, apiKey, model, useLLM } = config.effective();
    if (!useLLM) return denied('未配置 LLM：请在 设置 → LLM 设置 中配置后重试。');
    const message = await requestCompletion({ baseUrl, apiKey, model }, {
      messages: Array.isArray(payload?.messages) ? payload.messages : [],
      ...(Array.isArray(payload?.tools) && payload.tools.length ? { tools: payload.tools } : {}),
      temperature: payload?.temperature ?? 0.3,
    }, 180_000);
    return { ok: true, message };
  }));
  ipcMain.handle('ztool-plugin:capture-screen', (event) => broker(event, ['screen:capture'], async (plugin, valid) => {
    const displays = screen.getAllDisplays();
    const sources = await desktopCapturer.getSources({
      types: ['screen'], thumbnailSize: { width: 4096, height: 4096 },
    });
    if (!valid() || !perms.scopeAllowed(plugin.manifest.name, 'screen:capture', plugin.manifest)) {
      return denied('截屏权限已撤销。');
    }
    const parts = [];
    for (const d of displays) {
      const src = sources.find((s) => String(s.display_id) === String(d.id));
      if (src) parts.push({ bounds: d.bounds, dataURL: src.thumbnail.toDataURL() });
    }
    return { ok: true, parts };
  }));
  ipcMain.handle('ztool-plugin:list-windows', (event) => broker(event, ['windows:enumerate'], async (plugin, valid) => {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', LIST_WINDOWS_SCRIPT], {
      env: { ...process.env, SKIP_PID: String(process.pid) },
      windowsHide: true, timeout: 10_000,
    });
    if (!valid() || !perms.scopeAllowed(plugin.manifest.name, 'windows:enumerate', plugin.manifest)) {
      return denied('枚举窗口权限已撤销。');
    }
    return { ok: true, windows: JSON.parse(stdout.trim() || '[]') };
  }));
  ipcMain.handle('ztool-plugin:clipboard-image', (event, dataURL) => broker(event, ['clipboard:write'], async () => {
    const buf = imageBytes(dataURL);
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([buf], { type: 'image/png' }) })]);
    return { ok: true };
  }));
  ipcMain.handle('ztool-plugin:save-image', (event, dataURL) => broker(event, ['fs:write'], async (plugin, valid) => {
    const buf = imageBytes(dataURL);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const res = await dialog.showSaveDialog({
      title: '保存截图',
      defaultPath: path.join(os.homedir(), 'Pictures', 'ztool-' + stamp + '.png'),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (res.canceled || !res.filePath) {
      permissionAudit(plugin, '保存文件已取消', '保存对话框', false);
      return denied('已取消保存');
    }
    return serializePermission(async () => {
      if (!valid() || !perms.scopeAllowed(plugin.manifest.name, 'fs:write', plugin.manifest)) return denied('保存权限已撤销。');
      // 文件选择仅授权本次写入所选文件。
      await fs.writeFile(res.filePath, buf);
      permissionAudit(plugin, '保存文件', config.redact(res.filePath), true);
      return { ok: true, path: res.filePath };
    });
  }));
  ipcMain.on('ztool-plugin:close-window', (event) => {
    const entry = pluginWindows.get(event.sender.id);
    if (entry && pluginForSender(event)) entry.win.close();
  });
  ipcMain.handle('ztool-plugin:request-folder', (event, payload) => {
    const mode = payload?.mode;
    if (!['read', 'write'].includes(mode)) return denied('无效的文件夹授权模式。');
    return broker(event, ['fs:pick:' + mode], async (plugin, valid) => {
      const res = await dialog.showOpenDialog({
        title: '「' + labelFor(plugin) + '」请求' + (mode === 'write' ? '写入' : '读取') + '文件夹',
        properties: ['openDirectory'],
      });
      if (res.canceled || !res.filePaths?.[0]) {
        permissionAudit(plugin, '文件夹授权已取消', mode, false);
        return denied('已取消选择');
      }
      const folder = await fs.realpath(res.filePaths[0]);
      return serializePermission(async () => {
        if (!valid() || !(await perms.addFolderGrant(plugin.manifest, mode, folder))) return denied('文件夹权限已变更。');
        await syncSnapshot(plugin);
        permissionAudit(plugin, '文件夹授权', config.redact(mode + ' ' + folder), true);
        notifyStatus();
        return { ok: true, path: folder };
      });
    });
  });
  ipcMain.handle('ztool-plugin:read-image', async (event, requested) => {
    const plugin = pluginForSender(event);
    if (!plugin) return denied('无法验证插件来源。');
    const relative = typeof requested === 'string' && path.isAbsolute(requested);
    if (!relative) return denied('请提供图片的绝对路径。');
    try {
      const grants = () => perms.fsGrantsFor(plugin.manifest.name, plugin.manifest);
      const readable = () => {
        const { read } = grants();
        return fsPaths.allowedPath(requested, [...read, plugin.dir]);
      };
      const file = readable();
      const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.bmp': 'image/bmp' }[path.extname(file || '').toLowerCase()];
      if (!file || !mime) {
        permissionAudit(plugin, '图片读取拒绝', '路径未授权或格式不支持', false);
        return denied('图片路径未授权或格式不支持。');
      }
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return denied('图片不可读取或超过大小限制。');
      const data = await fs.readFile(file);
      if (pluginForSender(event) !== plugin || readable() !== file) return denied('图片权限已撤销。');
      return { ok: true, mime, data };
    } catch (err) {
      return denied(err.message);
    }
  });
  const icon = nativeImage.createFromPath(path.join(rootDir, 'assets', 'tray-icon.png'));
  win = new BrowserWindow({
    width: sizes.command[0], height: sizes.command[1], icon,
    show: false, frame: false, transparent: true, resizable: false, skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(srcDir, 'preload.cjs'), contextIsolation: true,
      nodeIntegration: false, sandbox: true, webviewTag: true,
    },
  });

  win.webContents.on('will-attach-webview', (event, preferences, params) => {
    const plugin = host.getByDir(host.pluginDirForUrl(params.src));
    if (!activePlugin(plugin) || params.partition !== 'ztool-plugin-' + plugin.manifest.name) {
      event.preventDefault();
      return;
    }
    Object.assign(preferences, {
      preload: pluginPreload, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      contextIsolation: true, sandbox: true, webSecurity: true,
    });
    pluginSession(plugin);
  });
  win.webContents.on('did-attach-webview', (_event, guest) => {
    protectPluginContents(guest);
    guest.on('console-message', (details) => {
      console.log(`[plugin-ui:${details.level}] ${details.message}`);
    });
    const id = guest.id;
    const plugin = [...host.plugins.values()].find((candidate) => candidate.session === guest.session);
    if (activePlugin(plugin)) pluginWebviews.set(id, { plugin, url: plugin.uiUrl, guest });
    guest.once('destroyed', () => pluginWebviews.delete(id));
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('blur', () => {
    if (activeView === 'command') win?.hide();
  });

  activeShortcut = registerShortcut(config.effective().shortcut);
  if (!icon.isEmpty()) {
    tray = new Tray(icon);
    tray.setToolTip('ztool');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: activeShortcut ? `显示 ztool（${activeShortcut}）` : '显示 ztool', click: showWindow },
      {
        label: '重新加载插件',
        click: () => {
          ready = host.reload().catch((err) => {
            activity.record({ kind: 'system', title: '插件重载失败', detail: config.redact(err.message), status: 'error' });
          });
        },
      },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]));
    tray.on('click', toggleWindow);
  }

  let quitting = false;
  let stopWatching;
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    stopWatching?.();
    globalShortcut.unregisterAll();
    host.shutdown().catch(console.error).finally(async () => {
      await permissionQueue;
      await fs.rmdir(grantDir).catch(() => {});
      activity.close();
      quitting = true;
      app.quit();
    });
  });

  ready = host.init();
  stopWatching = host.watch();
  await win.loadFile(path.join(srcDir, '../renderer/index.html'));
  await ready;
  const deep = process.env.ZTOOL_OPEN_WINDOW;
  if (deep) {
    const [dir, ...file] = deep.split(':');
    await openPluginWindow(host.getByDir(dir), file.join(':'));
  }
  const openPlugin = process.env.ZTOOL_OPEN_PLUGIN;
  if (openPlugin) {
    await ready;
    showWindow();
    win.webContents.send('ztool:open-plugin-ui', openPlugin);
  }
  // 无按键冒烟深链：ZTOOL_VIEW=plugins 等，配合 scripts/smoke-shot.mjs 只截窗口
  const openView = process.env.ZTOOL_VIEW;
  if (openView) {
    await ready;
    showWindow();
    win.webContents.send('ztool:open-view', openView);
  }
  const settingsFor = process.env.ZTOOL_SETTINGS;
  if (settingsFor) {
    await ready;
    openSettingsWindow(settingsFor);
  }
  // 窗口级自截屏（capturePage，只含本窗口像素，不碰桌面）
  const shotPath = process.env.ZTOOL_SHOT;
  if (shotPath) {
    await ready;
    setTimeout(async () => {
      try {
        const pluginEntry = [...pluginWebviews.values()].find((e) => e.plugin?.manifest?.name === process.env.ZTOOL_OPEN_PLUGIN);
        // guest 即 WebContents；settingsWin/win 是 BrowserWindow
        const targetWc = settingsWin && !settingsWin.isDestroyed()
          ? settingsWin.webContents
          : (pluginEntry?.guest && !pluginEntry.guest.isDestroyed() ? pluginEntry.guest : win.webContents);
        const image = await targetWc.capturePage();
        await fs.writeFile(shotPath, image.toPNG());
        console.log('[main] smoke shot saved:', shotPath);
      } catch (err) {
        console.error('[main] smoke shot failed:', err.message);
      }
    }, 1500);
  }
}

function handleLauncher(channel, callback) {
  ipcMain.handle(`ztool:${channel}`, (event, value) => {
    const sender = event.sender;
    const allowed = sender === win?.webContents || sender === settingsWin?.webContents;
    if (!allowed || event.senderFrame !== sender.mainFrame) {
      throw new Error('无法验证启动器来源。');
    }
    return callback(value);
  });
}

/** 插件设置独立窗口（右键卡片唤起），单例 */
let settingsWin = null;
function openSettingsWindow(pluginName) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.webContents.send('ztool:settings-plugin', pluginName);
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 560,
    height: 680,
    frame: false,
    transparent: true,
    resizable: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(srcDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  settingsWin.on('closed', () => { settingsWin = null; });
  settingsWin.loadFile(path.join(srcDir, '../renderer/plugin-settings.html')).then(() => {
    settingsWin?.webContents.send('ztool:settings-plugin', pluginName);
    settingsWin?.show();
  });
}

function registerShortcut(preferred) {
  const candidates = new Set([preferred, 'Ctrl+Alt+Z', 'Alt+Q', 'Ctrl+Shift+Z']);
  for (const accelerator of candidates) {
    if (typeof accelerator !== 'string' || !accelerator) continue;
    try {
      if (globalShortcut.register(accelerator, toggleWindow)) return accelerator;
    } catch (err) {
      console.warn('[main] 快捷键注册失败:', err.message);
    }
  }
  return '';
}

function resizeWindow(display = screen.getDisplayMatching(win.getBounds()), center = false) {
  const { x, y, width, height } = display.workArea;
  const [targetWidth, targetHeight] = sizes[activeView];
  const w = Math.min(targetWidth, width);
  const h = Math.min(targetHeight, height);
  const position = win.getPosition();
  win.setBounds({
    width: w, height: h,
    x: center ? x + Math.round((width - w) / 2) : Math.min(Math.max(x, position[0]), x + width - w),
    y: center ? y + Math.round((height - h) * 0.32) : Math.min(Math.max(y, position[1]), y + height - h),
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible()) {
    resizeWindow(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()), true);
    win.setAlwaysOnTop(true);
    win.show();
    win.webContents.send('ztool:shown');
  }
  win.moveTop();
  win.focus();
}

function toggleWindow() {
  if (win?.isVisible() && win.isFocused()) win.hide();
  else showWindow();
}
