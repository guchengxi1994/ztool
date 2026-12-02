import {
  app, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, globalShortcut,
  ipcMain, Tray, Menu, nativeImage, nativeTheme, net, protocol, safeStorage, screen,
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
import { PluginHost } from './lib/mcp-host.js';
import { requestCompletion, Router } from './lib/router.js';

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(srcDir, '../..');
const pluginPreload = path.join(srcDir, 'plugin-preload.cjs');
const sizes = { command: [760, 460], plugin: [880, 680], activity: [820, 620], settings: [760, 650] };

let win;
let tray;
let ready;
let host; // 模块级：平台能力函数（快捷键/原生窗口/来源校验）需要访问
let activeShortcut;
let activeView = 'command';
/** 插件原生窗口（overlay/pin）：webContents.id -> { dirName, win } */
const pluginWindows = new Map();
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

/** 校验 IPC 来源：launcher 内嵌 webview 或插件原生窗口，二者之一 */
function pluginDirForSender(event) {
  if (event.senderFrame !== event.sender.mainFrame) return null;
  if (event.sender.hostWebContents === win?.webContents) {
    return host.pluginDirForUrl(event.senderFrame?.url);
  }
  return pluginWindows.get(event.sender.id)?.dirName ?? null;
}

/** 打开通用插件原生窗口：overlay=全屏遮罩，pin=小置顶窗 */
function openPluginWindow(dirName, relUrl, mode = 'overlay') {
  const plugin = host.getPlugins().find((p) => p.dirName === dirName);
  if (!plugin || !relUrl) return { ok: false, text: `未知插件或窗口: ${dirName}/${relUrl}` };
  const dir = path.join(rootDir, 'plugins', dirName);
  const abs = path.resolve(dir, relUrl);
  if (!abs.startsWith(dir + path.sep)) return { ok: false, text: '窗口路径越界' };
  const url = pathToFileURL(abs).href;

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
      nodeIntegration: false, sandbox: true,
    },
  });
  w.setAlwaysOnTop(true, 'screen-saver');
  w.webContents.on('console-message', (_e, level, message) => {
    console.log(`[plugin-window:${dirName}:${level}] ${message}`);
  });
  pluginWindows.set(w.webContents.id, { dirName, win: w });
  w.on('closed', () => pluginWindows.delete(w.webContents.id));
  w.loadURL(url).then(() => {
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
    w.close();
  });
  return { ok: true };
}

/** 插件派生快捷键：plugin.json shortcuts -> 全局热键 -> tool / window / ui */
function registerPluginShortcuts() {
  for (const plugin of host.getPlugins()) {
    for (const sc of plugin.shortcuts || []) {
      if (!sc?.accelerator || !sc?.action) continue;
      const fire = () => {
        const a = sc.action;
        if (a.window) openPluginWindow(plugin.dirName, a.window, a.mode || 'overlay');
        else if (a.tool) host.callToolByDir(plugin.dirName, a.tool, a.args);
        else if (a.ui) {
          showWindow();
          win?.webContents.send('ztool:open-plugin-ui', plugin.dirName);
        }
      };
      const candidates = [sc.accelerator, ...(sc.fallbacks || [])];
      const used = candidates.find((acc) => globalShortcut.register(acc, fire));
      if (!used) {
        console.warn(`[main] 插件快捷键全被占用: ${plugin.dirName} ${candidates.join('/')}`);
      } else {
        console.log(`[main] 插件快捷键: ${used} -> ${plugin.dirName}`);
      }
    }
  }
}

async function bootstrap() {
  await app.whenReady();
  nativeTheme.themeSource = 'light';
  const userData = app.getPath('userData');
  const config = new ConfigStore(rootDir, userData, safeStorage);
  await config.init();
  const activity = new ActivityStore(userData);
  host = new PluginHost({
    pluginsDir: path.join(rootDir, 'plugins'),
    onEvent: ({ title, detail = '', ...event }) => activity.record({
      ...event, title: config.redact(title), detail: config.redact(detail),
    }),
    onDirective: (directive, ctx) => {
      if (directive?.openWindow && ctx?.dirName) {
        openPluginWindow(ctx.dirName, directive.openWindow.url, directive.openWindow.mode || 'overlay');
      }
    },
  });
  const router = new Router({ host, getConfig: () => config.effective() });
  const runner = new CommandRunner({ router, activity, redact: (value) => config.redact(value) });

  protocol.handle('ztool-file', (request) => {
    try {
      const { hostname, pathname } = new URL(request.url);
      const decoded = decodeURIComponent(pathname);
      const fsPath = hostname ? `//${hostname}${decoded}` : decoded.replace(/^\/(?=[a-z]:\/)/i, '');
      if (!path.isAbsolute(fsPath) || !/\.(jpe?g|png|bmp)$/i.test(fsPath)) {
        return new Response('Unsupported image path', { status: 400 });
      }
      return net.fetch(pathToFileURL(fsPath).href);
    } catch {
      return new Response('Invalid image path', { status: 400 });
    }
  });

  ready = host.init().catch((err) => {
    console.error('[main] 插件加载失败:', err);
    activity.record({ kind: 'system', title: '插件加载失败', detail: config.redact(err.message), status: 'error' });
  });

  handleLauncher('run', async (text) => {
    await ready;
    return runner.run(text);
  });
  handleLauncher('status', async () => {
    await ready;
    const { useLLM, model } = config.effective();
    return {
      llm: useLLM, model, shortcut: activeShortcut, toolCount: host.getTools().length,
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
  handleLauncher('hide', () => win?.hide());
  handleLauncher('view', (view) => {
    if (!Object.hasOwn(sizes, view)) return;
    activeView = view;
    resizeWindow();
  });

  ipcMain.handle('ztool-plugin:call', (event, payload) => {
    const plugin = host.pluginDirForUrl(event.senderFrame?.url);
    if (!plugin || event.sender.hostWebContents !== win?.webContents || event.senderFrame !== event.sender.mainFrame) {
      return { ok: false, text: '无法验证插件界面来源。' };
    }
    return host.callToolByDir(plugin, payload?.tool, payload?.args);
  });
  ipcMain.on('ztool-plugin:close', (event) => {
    if (event.sender.hostWebContents === win?.webContents && event.senderFrame === event.sender.mainFrame &&
        host.pluginDirForUrl(event.senderFrame?.url)) {
      win.webContents.send('ztool:exit-plugin-ui');
    }
  });

  // ---- 插件平台能力：原生窗口 / 截屏 / 窗口列表 / 剪贴板 / 保存 ----
  ipcMain.handle('ztool-plugin:open-window', (event, payload) => {
    const dir = pluginDirForSender(event);
    if (!dir) return { ok: false, text: '无法验证插件来源。' };
    return openPluginWindow(dir, payload?.url, payload?.mode || 'overlay');
  });
  ipcMain.handle('ztool-plugin:capture-screen', async (event) => {
    if (!pluginDirForSender(event)) return { ok: false, text: '无法验证插件来源。' };
    const displays = screen.getAllDisplays();
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 4096, height: 4096 },
    });
    const parts = [];
    for (const d of displays) {
      const src = sources.find((s) => String(s.display_id) === String(d.id));
      if (!src) continue;
      parts.push({ bounds: d.bounds, dataURL: src.thumbnail.toDataURL() });
    }
    return { ok: true, parts };
  });
  ipcMain.handle('ztool-plugin:list-windows', async (event) => {
    if (!pluginDirForSender(event)) return { ok: false, text: '无法验证插件来源。' };
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', LIST_WINDOWS_SCRIPT], {
        env: { ...process.env, SKIP_PID: String(process.pid) },
        windowsHide: true, timeout: 10_000,
      });
      return { ok: true, windows: JSON.parse(stdout.trim() || '[]') };
    } catch (err) {
      return { ok: false, text: err.message, windows: [] };
    }
  });
  ipcMain.handle('ztool-plugin:clipboard-image', async (event, dataURL) => {
    if (!pluginDirForSender(event)) return { ok: false, text: '无法验证插件来源。' };
    // Electron 45+ 剪贴板为 W3C 异步 API：write([ClipboardItem])
    const buf = Buffer.from(dataURL.split(',')[1], 'base64');
    await clipboard.write([
      new ClipboardItem({ 'image/png': new Blob([buf], { type: 'image/png' }) }),
    ]);
    return { ok: true };
  });
  ipcMain.handle('ztool-plugin:save-image', async (event, dataURL) => {
    const dir = pluginDirForSender(event);
    if (!dir) return { ok: false, text: '无法验证插件来源。' };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const res = await dialog.showSaveDialog({
      title: '保存截图',
      defaultPath: path.join(os.homedir(), 'Pictures', `ztool-${stamp}.png`),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, text: '已取消保存' };
    await fs.writeFile(res.filePath, Buffer.from(dataURL.split(',')[1], 'base64'));
    activity.record({ kind: 'plugin', title: '截图已保存', detail: config.redact(res.filePath), status: 'success' });
    return { ok: true, path: res.filePath };
  });
  ipcMain.on('ztool-plugin:close-window', (event) => {
    const entry = pluginWindows.get(event.sender.id);
    if (entry) entry.win.close();
  });

  ready.then(() => {
    registerPluginShortcuts();
    // 冒烟/深链入口：ZTOOL_OPEN_WINDOW=<插件目录名>:<相对url>
    const deep = process.env.ZTOOL_OPEN_WINDOW;
    if (deep) {
      const [dir, ...rest] = deep.split(':');
      openPluginWindow(dir, rest.join(':'), 'overlay');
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
    if (!host.pluginDirForUrl(params.src)) {
      event.preventDefault();
      return;
    }
    Object.assign(preferences, {
      preload: pluginPreload, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      contextIsolation: true, sandbox: true, webSecurity: true,
    });
  });
  win.webContents.on('did-attach-webview', (_event, guest) => {
    guest.setWindowOpenHandler(() => ({ action: 'deny' }));
    guest.on('will-navigate', (event) => event.preventDefault());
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
          ready = ready.then(() => host.reload()).catch((err) => {
            activity.record({ kind: 'system', title: '插件重载失败', detail: config.redact(err.message), status: 'error' });
          });
          ready.then(() => win?.webContents.send('ztool:status-changed'));
        },
      },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]));
    tray.on('click', toggleWindow);
  }

  let quitting = false;
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    globalShortcut.unregisterAll();
    ready.then(() => host.shutdown()).catch(console.error).finally(() => {
      activity.close();
      quitting = true;
      app.quit();
    });
  });

  await win.loadFile(path.join(srcDir, '../renderer/index.html'));
  const openPlugin = process.env.ZTOOL_OPEN_PLUGIN;
  if (openPlugin) {
    await ready;
    showWindow();
    win.webContents.send('ztool:open-plugin-ui', openPlugin);
  }
}

function handleLauncher(channel, callback) {
  ipcMain.handle(`ztool:${channel}`, (event, value) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('无法验证启动器来源。');
    }
    return callback(value);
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
