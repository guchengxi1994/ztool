import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

/**
 * 权限中间件（平台无关的策略层）。
 * - scope 命名对齐 macOS TCC 类别语义，迁移时 OS 层叠在其下
 * - grant 与 manifest hash 绑定：权限声明变化 => 重新申请
 * - 未声明的 scope 一律拒绝；未获同意的插件其工具调用整体拒绝
 * OS 级强制（macOS TCC / 沙箱）在平台实现层接入，本层只管"哪个插件能不能"。
 */
export const SCOPES = {
  'llm:complete': { label: '调用模型', detail: '经主进程使用已配置的 LLM 完成补全（密钥不出主进程）' },
  'screen:capture': { label: '截取屏幕', detail: '读取所有显示器的画面内容' },
  'windows:enumerate': { label: '枚举窗口', detail: '读取可见窗口的位置与大小' },
  'clipboard:write': { label: '写入剪贴板', detail: '把图片等内容放入系统剪贴板' },
  'fs:write': { label: '保存文件', detail: '通过保存对话框写入文件' },
  'window:open': { label: '打开原生窗口', detail: '创建置顶遮罩、图钉等窗口' },
  'system:wallpaper': { label: '修改壁纸', detail: '更改系统桌面壁纸' },
  'system:power': { label: '电源计划', detail: '设置/取消定时关机（Windows 关机倒计时）与定时休眠（系统计划任务）' },
  'fs:pick:read': { label: '请求读取文件夹', detail: '仅访问你在系统对话框中选择的文件夹' },
  'fs:pick:write': { label: '请求写入文件夹', detail: '仅访问你在系统对话框中选择的文件夹' },
  'fs:read:pictures': { label: '读取图片目录', detail: '列出系统图片目录中的文件' },
  'fs:read:desktop': { label: '读取桌面', detail: '列出桌面上的文件' },
  'fs:write:desktop': { label: '整理桌面', detail: '移动、归档桌面上的文件' },
};

// 语义 fs scope：展开为真实目录候选（OneDrive 接管桌面/图片时双候选）
const SEMANTIC_FS = Object.assign(Object.create(null), {
  'fs:read:desktop': () => desktopCandidates(),
  'fs:write:desktop': () => desktopCandidates(),
  'fs:read:pictures': () => picturesCandidates(),
});

function desktopCandidates() {
  const list = [path.join(os.homedir(), 'Desktop')];
  if (process.env.OneDrive) list.push(path.join(process.env.OneDrive, 'Desktop'));
  return list;
}
function picturesCandidates() {
  const list = [path.join(os.homedir(), 'Pictures')];
  if (process.env.OneDrive) list.push(path.join(process.env.OneDrive, 'Pictures'));
  return list;
}

/** 路径型 scope：fs:read:<path> / fs:write:<path>，~ 展开、绝对化 */
export function parseFsScope(scope) {
  const m = /^(fs:(read|write)):(.+)$/.exec(scope || '');
  if (!m || SEMANTIC_FS[scope]) return null;
  let p = m[3];
  if (p === '~' || /^~[/\\]/.test(p)) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p) || (process.platform === 'win32' && !/^(?:[a-z]:[/\\]|[/\\]{2})/i.test(p))) return null;
  return { mode: m[2], path: path.resolve(p) };
}

export const knownScope = (scope) => typeof scope === 'string' && (Object.hasOwn(SCOPES, scope) || Boolean(parseFsScope(scope)));

/** scope -> 实际目录列表（语义展开 / 路径型单元素 / 非 fs 返回 null） */
export function fsScopePaths(scope) {
  if (SEMANTIC_FS[scope]) return SEMANTIC_FS[scope]();
  const parsed = parseFsScope(scope);
  return parsed ? [parsed.path] : null;
}

export const scopeLabel = (s) => {
  if (Object.hasOwn(SCOPES, s)) return SCOPES[s].label;
  const parsed = parseFsScope(s);
  if (parsed) return parsed.mode === 'read' ? '读取文件夹' : '写入文件夹';
  return s;
};
export const scopeDetail = (s) => {
  if (Object.hasOwn(SCOPES, s)) return SCOPES[s].detail;
  const paths = fsScopePaths(s);
  return paths ? paths.join('、') : '';
};

export function manifestHash(manifest) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      name: manifest.name,
      version: manifest.version || '',
      permissions: manifest.permissions || [],
      ...(Object.keys(manifest.tool_permissions || {}).length ? { tools: manifest.tool_permissions } : {}),
      ...(Object.keys(manifest.window_permissions || {}).length ? { windows: manifest.window_permissions } : {}),
    }))
    .digest('hex')
    .slice(0, 16);
}

export class PermissionStore {
  constructor(file) {
    this.file = file;
    this.data = Object.create(null);
    this.pending = Promise.resolve();
  }

  async load() {
    try {
      Object.assign(this.data, JSON.parse(await fs.readFile(this.file, 'utf8')));
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('[permissions] 无法读取权限记录:', err.message);
    }
  }

  #update(name, change) {
    const task = this.pending.then(async () => {
      const record = change(this.record(name));
      if (!record) return false;
      const data = Object.assign(Object.create(null), this.data, { [name]: record });
      const temporary = `${this.file}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
      await fs.rename(temporary, this.file);
      this.data = data;
      return true;
    });
    this.pending = task.catch(() => {});
    return task;
  }

  record(name) {
    return this.data[name] || null;
  }

  current(manifest) {
    if (!manifest) return null;
    const record = this.record(manifest.name);
    if (record?.hash !== manifestHash(manifest)) return null;
    const scopes = Object.fromEntries(Object.entries(record.scopes || {}).filter(([scope]) => {
      if (manifest.permissions?.includes(scope)) return true;
      const folder = parseFsScope(scope);
      return folder && manifest.permissions?.includes(`fs:pick:${folder.mode}`);
    }));
    return { ...record, scopes, allow: Object.values(scopes).some((value) => value === true) };
  }

  /** 首次发现插件或权限声明变化时重新披露。 */
  needsConsent(manifest) {
    return !this.current(manifest);
  }

  enabled(manifest) {
    const record = this.current(manifest);
    return Boolean(record?.enabled ?? record?.allow);
  }

  disclose(manifest, enabled) {
    return this.#update(manifest.name, () => ({
      hash: manifestHash(manifest), enabled, scopes: {}, at: Date.now(),
    }));
  }

  async decide(name, manifest, allow) {
    const perms = manifest.permissions || [];
    return this.#update(name, () => ({
      hash: manifestHash(manifest),
      enabled: true,
      allow,
      scopes: Object.fromEntries(perms.map((s) => [s, allow])),
      at: Date.now(),
    }));
  }

  setScope(name, scope, allow, manifest) {
    if (name !== manifest?.name) return Promise.resolve(false);
    return this.setScopes(manifest, [scope], allow);
  }

  setScopes(manifest, keys, allow) {
    return this.#update(manifest.name, () => {
      const r = this.current(manifest);
      if (!r || !this.enabled(manifest) || keys.some((scope) => !manifest.permissions?.includes(scope) && !Object.hasOwn(r.scopes, scope))) return null;
      const scopes = { ...r.scopes, ...Object.fromEntries(keys.map((scope) => [scope, allow])) };
      if (!allow) {
        for (const scope of Object.keys(scopes)) {
          const folder = parseFsScope(scope);
          if (folder && !manifest.permissions.includes(scope) && keys.includes(`fs:pick:${folder.mode}`)) scopes[scope] = false;
        }
      }
      return { ...r, scopes, allow: Object.values(scopes).some(Boolean) };
    });
  }

  /** 启用状态独立于敏感权限的授权。 */
  pluginAllowed(name, manifest) {
    if (name !== manifest?.name || !manifest) return false;
    return this.enabled(manifest);
  }

  /** scope 级：已授予即可（声明于 manifest 或运行时 JIT 授权） */
  scopeAllowed(name, scope, manifest) {
    const record = name === manifest?.name ? this.current(manifest) : null;
    if (!(record?.enabled ?? record?.allow) || record.scopes?.[scope] !== true) return false;
    if (manifest.permissions.includes(scope)) return true;
    const folder = parseFsScope(scope);
    return Boolean(folder && record.scopes[`fs:pick:${folder.mode}`] === true);
  }

  /** JIT 文件夹授权（powerbox 语义：用户选目录 = 同意） */
  addFolderGrant(manifest, mode, absPath) {
    return this.#update(manifest.name, () => {
      if (!this.scopeAllowed(manifest.name, `fs:pick:${mode}`, manifest)) return null;
      const r = this.current(manifest);
      return { ...r, scopes: { ...r.scopes, [`fs:${mode}:${path.resolve(absPath)}`]: true } };
    });
  }

  /** 导出给 fs-guard 快照：{ read: [abs...], write: [abs...] } */
  fsGrantsFor(name, manifest) {
    const out = { read: [], write: [] };
    for (const scope of Object.keys(this.current(manifest)?.scopes || {})) {
      if (!this.scopeAllowed(name, scope, manifest)) continue;
      const paths = fsScopePaths(scope);
      if (!paths) continue;
      const mode = scope.startsWith('fs:write:') ? 'write' : 'read';
      out[mode].push(...paths);
    }
    return out;
  }
}
