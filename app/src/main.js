import {
  app, BrowserWindow, globalShortcut, ipcMain, Tray, Menu, nativeImage,
  nativeTheme, net, protocol, safeStorage, screen,
} from 'electron';
import path from 'node:path';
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
let activeShortcut;
let activeView = 'command';

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  bootstrap().catch((err) => {
    console.error('[main] 启动失败:', err);
    app.exit(1);
  });
}

async function bootstrap() {
  await app.whenReady();
  nativeTheme.themeSource = 'light';
  const userData = app.getPath('userData');
  const config = new ConfigStore(rootDir, userData, safeStorage);
  await config.init();
  const activity = new ActivityStore(userData);
  const host = new PluginHost({
    pluginsDir: path.join(rootDir, 'plugins'),
    onEvent: ({ title, detail = '', ...event }) => activity.record({
      ...event, title: config.redact(title), detail: config.redact(detail),
    }),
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
