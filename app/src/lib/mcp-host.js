import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 插件宿主：扫描 plugins/ 目录，把每个插件作为独立进程拉起（MCP over stdio），
 * 聚合所有工具。插件崩溃不影响主程序，进程隔离。
 *
 * 插件目录结构：
 *   plugins/<name>/plugin.json   清单 { name, displayName, description, entry }
 *   plugins/<name>/index.js      MCP server 入口
 *
 * 本模块不依赖 Electron，可单独在 node 里测试。
 */
export class PluginHost {
  constructor({ pluginsDir, log = console, onEvent = () => {}, onDirective = () => {} }) {
    this.pluginsDir = pluginsDir;
    this.log = log;
    this.onEvent = onEvent;
    /** 工具结果 structuredContent.ztool 里的平台指令（如 openWindow），由 main 实现 */
    this.onDirective = onDirective;
    /** fullName -> { client, pluginName, displayName, toolName, description, inputSchema } */
    this.tools = new Map();
    /** pluginName -> { client, manifest, dir } */
    this.plugins = new Map();
    /** 目录名 -> pluginName（插件 UI 的调用来源校验用） */
    this.dirToName = new Map();
  }

  pluginDirForUrl(url) {
    return this.getPlugins().find((plugin) => plugin.uiUrl === url)?.dirName ?? null;
  }

  /** 插件清单、工具和可选 UI 入口，供工作台显示。 */
  getPlugins() {
    return [...this.plugins.values()].map(({ manifest, dir, uiUrl }) => ({
      dirName: path.basename(dir),
      name: manifest.name,
      displayName: manifest.displayName || manifest.name,
      description: manifest.description || '',
      uiUrl,
      shortcuts: Array.isArray(manifest.shortcuts) ? manifest.shortcuts : [],
      tools: [...this.tools.values()]
        .filter((tool) => tool.pluginName === manifest.name)
        .map(({ toolName, description }) => ({ name: toolName, description })),
    }));
  }

  /** 按插件目录名调用其工具（插件 UI 桥接用） */
  callToolByDir(dirName, toolName, args) {
    const pluginName = this.dirToName.get(dirName);
    if (!pluginName) return Promise.resolve({ ok: false, text: `未知插件目录: ${dirName}` });
    const fullName = `${String(pluginName).replace(/[^a-zA-Z0-9_]/g, '_')}__${toolName}`;
    if (this.tools.get(fullName)?.pluginName !== pluginName) {
      return Promise.resolve({ ok: false, text: `此插件没有工具: ${toolName}` });
    }
    return this.callTool(fullName, args, { source: 'plugin-ui' });
  }

  async init() {
    let entries;
    try {
      entries = await fs.readdir(this.pluginsDir, { withFileTypes: true });
    } catch {
      this.log.warn?.(`[host] 插件目录不存在: ${this.pluginsDir}`);
      this.onEvent({ kind: 'system', title: '找不到插件目录', detail: this.pluginsDir, status: 'error' });
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(this.pluginsDir, ent.name);
      try {
        const manifest = JSON.parse(
          await fs.readFile(path.join(dir, 'plugin.json'), 'utf8')
        );
        await this.#connectPlugin(dir, manifest);
      } catch (err) {
        this.log.error?.(`[host] 插件 ${ent.name} 加载失败: ${err.message}`);
        this.onEvent({ kind: 'system', title: `插件加载失败 · ${ent.name}`, detail: err.message, status: 'error' });
      }
    }
    this.log.log?.(
      `[host] 已加载 ${this.plugins.size} 个插件 / ${this.tools.size} 个工具`
    );
    this.onEvent({ kind: 'system', title: '插件加载完成', detail: `${this.plugins.size} 个插件 · ${this.tools.size} 个工具` });
  }

  async #connectPlugin(dir, manifest) {
    if (typeof manifest.name !== 'string' || !manifest.name.trim()) throw new Error('插件清单缺少名称');
    const pluginName = manifest.name.replace(/[^a-zA-Z0-9_]/g, '_');
    if ([...this.plugins.keys()].some((name) => name.replace(/[^a-zA-Z0-9_]/g, '_') === pluginName)) {
      throw new Error(`插件名称冲突: ${manifest.name}`);
    }
    let uiUrl = null;
    if (manifest.ui) {
      try {
        const ui = await fs.realpath(path.resolve(dir, manifest.ui));
        const relative = path.relative(await fs.realpath(dir), ui);
        if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !(await fs.stat(ui)).isFile()) {
          throw new Error('UI 入口须位于插件目录内');
        }
        uiUrl = pathToFileURL(ui).href;
      } catch (err) {
        this.onEvent({ kind: 'system', title: `插件界面加载失败 · ${manifest.name}`, detail: err.message, status: 'error' });
      }
    }
    const entry = path.join(dir, manifest.entry || 'index.js');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    for (const key of Object.keys(env)) {
      if (['ZTOOL_API_KEY', 'OPENAI_API_KEY'].includes(key.toUpperCase())) delete env[key];
    }
    const transport = new StdioClientTransport({
      // 关键技巧：Electron 打包后没有独立 node，用 process.execPath +
      // ELECTRON_RUN_AS_NODE=1 让 Electron 二进制当 node 用；开发环境下
      // process.execPath 是 node 本身，同样成立。
      command: process.execPath,
      args: [entry],
      env,
      stderr: 'inherit',
    });
    const client = new Client({ name: 'ztool-host', version: '0.1.0' });
    let tools;
    try {
      await client.connect(transport, { timeout: 10_000 });
      ({ tools } = await client.listTools(undefined, { timeout: 10_000 }));
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
    this.plugins.set(manifest.name, { client, manifest, dir, uiUrl });
    this.dirToName.set(path.basename(dir), manifest.name);

    for (const tool of tools) {
      const fullName = `${pluginName}__${tool.name}`;
      this.tools.set(fullName, {
        client,
        pluginName: manifest.name,
        displayName: manifest.displayName || manifest.name,
        toolName: tool.name,
        description: `[${manifest.displayName || manifest.name}] ${tool.description || ''}`,
        inputSchema: tool.inputSchema,
      });
    }
    this.log.log?.(`[host] 插件 ${manifest.name} 就绪（${tools.length} 个工具）`);
  }

  /** 供路由使用的工具列表 */
  getTools() {
    return [...this.tools.entries()].map(([fullName, t]) => ({
      fullName,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  async callTool(fullName, args, { source = 'mcp', runId = null } = {}) {
    const t = this.tools.get(fullName);
    const started = Date.now();
    let result;
    try {
      if (!t) throw new Error(`未知工具: ${fullName}`);
      const res = await t.client.callTool({ name: t.toolName, arguments: args ?? {} });
      const text = (res.content || [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      result = { ok: !res.isError, text: text || '(无输出)', structured: res.structuredContent ?? null };
      // MCP 标准字段 structuredContent 承载平台指令，宿主转发给 main 执行
      if (result.ok && result.structured?.ztool) {
        this.onDirective(result.structured.ztool, {
          pluginName: t.pluginName,
          dirName: [...this.dirToName.entries()].find(([, n]) => n === t.pluginName)?.[0],
        });
      }
    } catch (err) {
      result = { ok: false, text: `调用失败: ${err.message}` };
    }
    this.onEvent({
      kind: 'plugin', title: t ? `${t.displayName} · ${t.toolName}` : String(fullName),
      detail: result.ok ? '' : result.text, status: result.ok ? 'success' : 'error',
      durationMs: Date.now() - started, source, runId,
    });
    return result;
  }

  async reload() {
    await this.shutdown();
    await this.init();
  }

  async shutdown() {
    for (const { client } of this.plugins.values()) {
      try {
        await client.close();
      } catch {
        // 插件进程可能已退出，忽略
      }
    }
    this.plugins.clear();
    this.tools.clear();
    this.dirToName.clear();
  }
}
