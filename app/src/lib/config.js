import fs from 'node:fs';
import path from 'node:path';

const DEFAULTS = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  useLLM: null,
  shortcut: 'Alt+Z',
};

export class ConfigStore {
  constructor(rootDir, userData, safeStorage, env = process.env) {
    this.file = env.ZTOOL_CONFIG || path.join(rootDir, 'config.json');
    this.settingsFile = path.join(userData, 'settings.json');
    this.safeStorage = safeStorage;
    this.overrides = {
      baseUrl: env.ZTOOL_BASE_URL,
      apiKey: env.ZTOOL_API_KEY || env.OPENAI_API_KEY,
      model: env.ZTOOL_MODEL,
    };
    this.legacy = this.fileConfig();
    this.local = {};
    this.savedKey = '';
    try {
      this.local = readSettings(this.settingsFile);
    } catch (err) {
      console.warn('[config] 无法读取应用设置:', err.message);
    }
  }

  async init() {
    if (!this.local.encryptedKey) return;
    try {
      const { result } = await this.safeStorage.decryptStringAsync(Buffer.from(this.local.encryptedKey, 'base64'));
      this.savedKey = result;
    } catch {
      console.warn('[config] 无法解密已保存的 API Key');
    }
  }

  fileConfig() {
    try {
      return readSettings(this.file);
    } catch (err) {
      console.warn('[config] 无法读取配置文件:', err.message);
      return {};
    }
  }

  effective(local = this.local) {
    const config = { ...DEFAULTS, ...this.legacy };
    for (const field of ['baseUrl', 'model', 'useLLM']) {
      if (Object.hasOwn(local, field)) config[field] = local[field];
    }
    if (Object.hasOwn(local, 'encryptedKey')) config.apiKey = this.savedKey;
    for (const [field, value] of Object.entries(this.overrides)) {
      if (value) config[field] = value;
    }
    config.apiKey = normalizeApiKey(config.apiKey);
    config.mode = config.useLLM;
    config.useLLM = config.useLLM ?? Boolean(config.apiKey);
    return config;
  }

  settings() {
    const { baseUrl, model, mode, useLLM, apiKey } = this.effective();
    return {
      baseUrl, model, mode, useLLM, hasKey: Boolean(apiKey),
      overrides: Object.keys(this.overrides).filter((field) => this.overrides[field]),
    };
  }

  redact(text) {
    let value = String(text);
    const keys = [this.savedKey, this.legacy.apiKey, this.overrides.apiKey].flatMap((key) => [key, normalizeApiKey(key)]);
    for (const key of new Set(keys)) {
      if (typeof key === 'string' && key) value = value.replaceAll(key, '[已隐藏]');
    }
    return value;
  }

  prepare(values) {
    if (!values || ![null, true, false].includes(values.mode)) throw new Error('请选择执行模式。');
    const next = { ...this.local, useLLM: values.mode };
    if (!this.overrides.baseUrl) next.baseUrl = validateBaseUrl(values.baseUrl);
    if (!this.overrides.model) {
      if (typeof values.model !== 'string' || !values.model.trim()) throw new Error('请输入模型名称。');
      next.model = values.model.trim();
    }
    let key;
    if (!this.overrides.apiKey) {
      if (values.clearKey === true) key = '';
      else if (typeof values.apiKey === 'string' && values.apiKey.trim()) key = normalizeApiKey(values.apiKey);
    }
    return { next, key };
  }

  preview(values) {
    const { next, key } = this.prepare(values);
    const config = this.effective(next);
    if (key !== undefined) config.apiKey = key;
    return { ...config, baseUrl: validateBaseUrl(config.baseUrl), useLLM: config.mode ?? Boolean(config.apiKey) };
  }

  async save(values) {
    const { next, key } = this.prepare(values);
    if (key !== undefined) {
      if (key && !(await this.safeStorage.isAsyncEncryptionAvailable())) throw new Error('系统密钥加密不可用。');
      next.encryptedKey = key ? (await this.safeStorage.encryptStringAsync(key)).toString('base64') : null;
    }
    const temporary = `${this.settingsFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, this.settingsFile);
    } catch (err) {
      fs.rmSync(temporary, { force: true });
      throw err;
    }
    this.local = next;
    if (key !== undefined) this.savedKey = key;
    return this.settings();
  }
}

function readSettings(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('设置需要是 JSON 对象。');
    return value;
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

function validateBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('请输入完整的服务地址，包括 http:// 或 https://。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('服务地址须使用 HTTP 或 HTTPS，且不能包含凭据、查询参数或片段。');
  }
  return url.href.replace(/\/+$/, '');
}

function normalizeApiKey(value) {
  return typeof value === 'string' ? value.trim().replace(/^Bearer[ \t]+/i, '').trim() : '';
}

export function completionEndpoint(value) {
  const url = validateBaseUrl(value);
  return url.endsWith('/chat/completions') ? url : `${url}/chat/completions`;
}
