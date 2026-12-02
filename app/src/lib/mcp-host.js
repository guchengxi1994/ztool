import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { knownScope } from './permissions.js';
import paths from './fs-paths.cjs';

const toolPrefix = (name) => name.replace(/-/g, '_');
export const platformSupported = (manifest) => !manifest.support_platforms?.length ||
  manifest.support_platforms.includes(process.platform);

export async function pluginFile(dir, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw new Error('无效的插件文件路径');
  const root = await fs.realpath(dir);
  const file = await fs.realpath(path.resolve(root, relative));
  if (!paths.contains(root, file) || !(await fs.stat(file)).isFile()) throw new Error('插件文件须位于插件目录内');
  return file;
}

function validateManifest(manifest) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(manifest?.name || '') || typeof manifest.name !== 'string') {
    throw new Error('插件名称只允许字母、数字、连字符和下划线');
  }
  const permissions = manifest.permissions ?? [];
  if (!Array.isArray(permissions) || permissions.some((scope) => !knownScope(scope))) throw new Error('插件声明了无效权限');
  for (const key of ['tool_permissions', 'window_permissions']) {
    const mapping = manifest[key] ?? {};
    if (typeof mapping !== 'object' || Array.isArray(mapping) ||
        Object.values(mapping).some((scopes) => !Array.isArray(scopes) || scopes.some((scope) => !permissions.includes(scope)))) {
      throw new Error(key + ' 须使用插件的 permissions 声明');
    }
  }
  for (const key of ['shortcuts', 'support_platforms']) {
    if (manifest[key] != null && !Array.isArray(manifest[key])) throw new Error(key + ' 应为数组');
  }
  return { ...manifest, permissions, tool_permissions: manifest.tool_permissions ?? {} };
}

export class PluginHost {
  constructor({
    pluginsDir, log = console, onEvent = () => {}, onDirective = () => {}, onChange = () => {},
    onUnload = () => {}, gate = null, canStart = () => true, guardPath = null, fsGrants = null, grantFileFor = null,
  }) {
    Object.assign(this, { pluginsDir, log, onEvent, onDirective, onChange, onUnload, gate, canStart, guardPath, fsGrants, grantFileFor });
    this.tools = new Map();
    this.plugins = new Map();
    this.directories = new Map();
    this.pending = Promise.resolve();
    this.generation = 0;
    this.changes = new Map();
  }

  getByDir(dirName) {
    return this.directories.get(dirName);
  }

  pluginDirForUrl(url) {
    if (!url) return null;
    return [...this.plugins.values()].find((p) => p.state === 'ready' && p.uiUrl === url)?.dirName ?? null;
  }

  getPlugins() {
    return [...this.plugins.values()].map(({ manifest, dirName, uiUrl, state, generation, error }) => ({
      dirName, uiUrl, state, generation, error,
      name: manifest.name,
      displayName: manifest.displayName || manifest.name,
      description: manifest.description || '',
      version: manifest.version || '',
      supportPlatforms: manifest.support_platforms ?? null,
      supported: platformSupported(manifest),
      permissions: manifest.permissions,
      tool_permissions: manifest.tool_permissions,
      shortcuts: manifest.shortcuts ?? [],
      tools: [...this.tools.values()]
        .filter((tool) => tool.pluginName === manifest.name)
        .map(({ toolName, description }) => ({ name: toolName, description })),
    }));
  }

  callToolByDir(dirName, toolName, args, options = {}) {
    const plugin = this.getByDir(dirName);
    const fullName = plugin && typeof toolName === 'string' && toolPrefix(plugin.manifest.name) + '__' + toolName;
    if (!plugin || this.tools.get(fullName)?.pluginName !== plugin.manifest.name) {
      return Promise.resolve({ ok: false, text: plugin?.state === 'unsupported' ? '插件不支持当前平台。' : '插件或工具当前不可用。' });
    }
    return this.callTool(fullName, args, { source: 'plugin-ui', ...options });
  }

  init() { return this.reload([]); }

  reload(dirty = '*') {
    return this.#enqueue(() => this.#reconcile(dirty));
  }

  #enqueue(task) {
    const result = this.pending.then(task);
    this.pending = result.catch(() => {});
    return result;
  }

  watch() {
    const dirty = new Set();
    let all = false;
    let timer;
    const watcher = watch(this.pluginsDir, { recursive: true }, (_type, file) => {
      const parts = file?.split(/[/\\]/);
      if (parts?.some((part) => ['node_modules', '.git'].includes(part))) return;
      if (parts?.[0]) {
        dirty.add(parts[0]);
        this.changes.set(parts[0], (this.changes.get(parts[0]) || 0) + 1);
      }
      else all = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const changes = all ? '*' : [...dirty];
        dirty.clear();
        all = false;
        this.reload(changes).catch((err) => this.#logError('插件目录更新失败', err));
      }, 300);
    });
    watcher.on('error', (err) => this.#logError('无法监听插件目录', err));
    return () => { clearTimeout(timer); watcher.close(); };
  }

  unchanged(plugin) {
    return this.getByDir(plugin.dirName) === plugin && (this.changes.get(plugin.dirName) || 0) === plugin.revision;
  }

  async #reconcile(dirty) {
    let entries;
    try {
      entries = await fs.readdir(this.pluginsDir, { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      entries = [];
    }
    const dirs = new Set(entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name));
    for (const [dirName, plugin] of this.directories) {
      if (!dirs.has(dirName) || dirty === '*' || dirty.includes(dirName)) {
        await this.#unload(plugin, dirs.has(dirName) ? '插件卸载以重载' : '插件已移除');
      }
    }

    for (const dirName of [...dirs].sort()) {
      if (this.directories.has(dirName)) continue;
      const dir = path.join(this.pluginsDir, dirName);
      const revision = this.changes.get(dirName) || 0;
      let plugin;
      try {
        const manifest = validateManifest(JSON.parse(await fs.readFile(path.join(dir, 'plugin.json'), 'utf8')));
        if ([...this.plugins.keys()].some((name) => toolPrefix(name).toLowerCase() === toolPrefix(manifest.name).toLowerCase())) {
          throw new Error('插件名称冲突: ' + manifest.name);
        }
        plugin = { dirName, dir, manifest, revision, generation: ++this.generation, state: 'pending', uiUrl: null };
        this.directories.set(dirName, plugin);
        this.plugins.set(manifest.name, plugin);
        if (!platformSupported(manifest)) plugin.state = 'unsupported';
        else if (await this.canStart(plugin)) {
          if (!this.unchanged(plugin)) continue;
          if (manifest.ui) plugin.uiUrl = pathToFileURL(await pluginFile(dir, manifest.ui)).href;
          await this.#connect(plugin);
        }
        this.onEvent({ kind: 'system', title: '插件已发现 · ' + manifest.name, detail: plugin.state });
      } catch (err) {
        if (plugin) Object.assign(plugin, { state: 'error', error: err.message });
        if (err.code !== 'ENOENT' || plugin) this.#logError('插件加载失败 · ' + dirName, err);
      }
    }
    this.onChange();
  }

  async #connect(plugin) {
    const { dir, manifest } = plugin;
    const entry = await pluginFile(dir, manifest.entry || 'index.js');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    for (const key of Object.keys(env)) {
      if (['ZTOOL_API_KEY', 'OPENAI_API_KEY', 'NODE_OPTIONS'].includes(key.toUpperCase())) delete env[key];
    }
    if (this.guardPath) {
      env.ZTOOL_FS_GRANTS = JSON.stringify(this.fsGrants?.(manifest.name, manifest) || { read: [], write: [] });
      env.ZTOOL_GRANT_FILE = this.grantFileFor?.(plugin) || '';
      env.ZTOOL_PLUGIN_DIR = dir;
      env.ZTOOL_DEPENDENCIES = path.resolve(import.meta.dirname, '../../../node_modules');
    }
    const client = new Client({ name: 'ztool-host', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: this.guardPath ? ['--require', this.guardPath, entry] : [entry],
      env,
      stderr: 'inherit',
    });
    try {
      await client.connect(transport, { timeout: 5000 });
      const { tools } = await client.listTools(undefined, { timeout: 5000 });
      plugin.client = client;
      plugin.state = 'ready';
      for (const tool of tools) {
        this.tools.set(toolPrefix(manifest.name) + '__' + tool.name, {
          client, pluginName: manifest.name, dirName: plugin.dirName, toolName: tool.name,
          displayName: manifest.displayName || manifest.name,
          description: '[' + (manifest.displayName || manifest.name) + '] ' + (tool.description || ''),
          inputSchema: tool.inputSchema,
          scopes: Object.hasOwn(manifest.tool_permissions, tool.name) ? manifest.tool_permissions[tool.name] : manifest.permissions,
        });
      }
      client.onclose = () => {
        if (plugin.client !== client || plugin.state !== 'ready') return;
        this.#removeTools(plugin);
        plugin.client = null;
        plugin.state = 'error';
        plugin.error = 'MCP 进程已退出，可从托盘重新加载。';
        Promise.resolve(this.onUnload(plugin)).catch((err) => this.#logError('插件清理失败', err));
        this.#logError('插件进程退出 · ' + manifest.name, new Error(plugin.error));
        this.onChange();
      };
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
  }

  #removeTools(plugin) {
    for (const [key, tool] of this.tools) {
      if (tool.dirName === plugin.dirName) this.tools.delete(key);
    }
  }

  async #unload(plugin, reason) {
    plugin.state = 'unloading';
    this.#removeTools(plugin);
    this.directories.delete(plugin.dirName);
    this.plugins.delete(plugin.manifest.name);
    await this.onUnload(plugin);
    await plugin.client?.close().catch(() => {});
    if (reason) this.onEvent({ kind: 'system', title: reason + ' · ' + plugin.manifest.name });
  }

  #logError(title, err) {
    this.log.error?.('[host]', title, err.message);
    this.onEvent({ kind: 'system', title, detail: err.message, status: 'error' });
  }

  getTools() {
    return [...this.tools.entries()].map(([fullName, t]) => ({ fullName, description: t.description, inputSchema: t.inputSchema }));
  }

  async callTool(fullName, args, { source = 'mcp', runId = null } = {}) {
    const t = this.tools.get(fullName);
    const started = Date.now();
    let result;
    try {
      if (!t) {
        const unsupported = [...this.plugins.values()].some((p) => p.state === 'unsupported' &&
          typeof fullName === 'string' && fullName.startsWith(toolPrefix(p.manifest.name) + '__'));
        throw new Error(unsupported ? '插件不支持当前平台。' : '工具当前不可用: ' + fullName);
      }
      const plugin = this.getByDir(t.dirName);
      const denied = await this.gate?.(plugin, t.scopes, { source, args, tool: t.toolName });
      if (denied) throw new Error(denied);
      if (this.tools.get(fullName) !== t || !this.unchanged(plugin)) throw new Error('插件已更新或移除，请重试。');

      const res = await t.client.callTool({ name: t.toolName, arguments: args ?? {} });
      const text = (res.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      result = { ok: !res.isError, text: text || '（无输出）', structured: res.structuredContent ?? null };
      if (result.ok && result.structured?.ztool) {
        if (this.tools.get(fullName) !== t || !this.unchanged(plugin)) throw new Error('插件已更新或移除。');
        const directiveResult = await this.onDirective(result.structured.ztool, plugin);
        if (directiveResult?.ok === false) result = directiveResult;
      }
    } catch (err) {
      result = { ok: false, text: '调用失败: ' + err.message };
    }
    this.onEvent({
      kind: 'plugin', title: t ? t.displayName + ' · ' + t.toolName : String(fullName),
      detail: result.ok ? '' : result.text, status: result.ok ? 'success' : 'error',
      durationMs: Date.now() - started, source, runId,
    });
    return result;
  }

  shutdown() {
    return this.#enqueue(async () => {
      await Promise.all([...this.directories.values()].map((plugin) => this.#unload(plugin)));
    });
  }
}
