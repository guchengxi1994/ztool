import fs from 'node:fs/promises';
import path from 'node:path';

export const PLUGIN_CONFIG_ENV = 'ZTOOL_PLUGIN_CONFIG';
const types = new Set(['text', 'url', 'secret', 'number', 'integer', 'boolean', 'select']);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasValue = (value) => value !== undefined;
const maxConfigBytes = 16_000;

function resolveField(field, stored) {
  return Object.hasOwn(stored, field.key) && stored[field.key]?.type === field.type ? stored[field.key] : null;
}

export function parsePluginConfig(spec) {
  if (spec === undefined) return null;
  if (!isObject(spec) || spec.version !== 1 || !Array.isArray(spec.fields) || !spec.fields.length || spec.fields.length > 40) {
    throw new Error('插件 config 应声明 version: 1 和 1–40 个字段。');
  }
  const keys = new Set();
  const fields = spec.fields.map((field) => {
    if (!isObject(field) || typeof field.key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(field.key) || keys.has(field.key) ||
        !types.has(field.type) || typeof field.label !== 'string' || !field.label.trim() ||
        (field.required !== undefined && typeof field.required !== 'boolean')) {
      throw new Error('插件配置字段须有唯一的 key、label 和受支持的 type。');
    }
    keys.add(field.key);
    const { key, type, label, description, placeholder, required = false, min, max } = field;
    const normalized = { key, type, label, required };
    for (const [property, value] of Object.entries({ description, placeholder })) {
      if (value === undefined) continue;
      if (typeof value !== 'string') throw new Error(`配置项「${label}」的 ${property} 应为字符串。`);
      normalized[property] = value;
    }
    if (min !== undefined || max !== undefined) {
      const bounds = [min, max].filter(hasValue);
      if (!['number', 'integer'].includes(type) || !bounds.every(type === 'integer' ? Number.isSafeInteger : Number.isFinite) || min > max) {
        throw new Error(`配置项「${label}」的数字范围无效。`);
      }
      Object.assign(normalized, { min, max });
    }
    if (type === 'select') {
      const options = field.options;
      if (!Array.isArray(options) || !options.length || options.some((option) => !isObject(option) ||
          typeof option.value !== 'string' || !option.value.trim() || option.value.trim() !== option.value ||
          typeof option.label !== 'string' || !option.label.trim()) || new Set(options.map((option) => option.value)).size !== options.length) {
        throw new Error(`配置项「${label}」须提供值唯一的下拉选项。`);
      }
      normalized.options = options.map(({ value, label }) => ({ value, label }));
    }
    if (Object.hasOwn(field, 'default')) {
      if (type === 'secret') throw new Error(`密钥「${label}」不能在 manifest 中声明默认值。`);
      const value = validateValue(normalized, field.default);
      if (!hasValue(value)) throw new Error(`配置项「${label}」的默认值不能为空。`);
      normalized.default = value;
    }
    if (type === 'boolean' && !Object.hasOwn(normalized, 'default')) normalized.default = false;
    return normalized;
  });
  return { version: 1, fields };
}

function validateValue(field, value) {
  const { type, label, min, max, options } = field;
  const invalid = () => new Error(`配置项「${label}」的值或格式无效。`);
  if (value === null || (typeof value === 'string' && !value.trim())) return undefined;
  if (type === 'boolean') {
    if (typeof value !== 'boolean') throw invalid();
    return value;
  }
  if (type === 'number' || type === 'integer') {
    const valid = type === 'integer' ? Number.isSafeInteger(value) : Number.isFinite(value);
    if (!valid || value < min || value > max) throw invalid();
    return value;
  }
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) throw invalid();
  const text = value.trim();
  if (type === 'url') {
    let url;
    try { url = new URL(text); } catch { throw invalid(); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw invalid();
  }
  if (type === 'select' && !options.some((option) => option.value === text)) throw invalid();
  return text;
}

export class PluginConfigStore {
  constructor(directory, safeStorage) {
    this.directory = directory;
    this.safeStorage = safeStorage;
  }

  file(name) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) throw new Error('插件名称无效。');
    return path.join(this.directory, `plugin-${name}.json`);
  }

  async #read(name) {
    try {
      const record = JSON.parse(await fs.readFile(this.file(name), 'utf8'));
      if (record?.version === 1 && isObject(record.fields)) return record.fields;
      throw new Error('Invalid plugin config record');
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw new Error('无法读取插件配置文件。');
    }
  }

  async #resolve(spec, stored) {
    const values = Object.create(null);
    const missing = [];
    const invalid = [];
    for (const field of spec.fields) {
      const item = resolveField(field, stored);
      let value = field.default;
      if (item) {
        try {
          const raw = field.type === 'secret'
            ? (await this.safeStorage.decryptStringAsync(Buffer.from(item.encrypted, 'base64'))).result : item.value;
          value = validateValue(field, raw) ?? field.default;
        } catch {
          invalid.push(field.key);
          value = undefined;
        }
      }
      if (hasValue(value)) values[field.key] = value;
      else if (field.required) missing.push(field.key);
    }
    const tooLarge = Buffer.byteLength(JSON.stringify(values)) > maxConfigBytes;
    return { values, missing, invalid, tooLarge };
  }

  async runtime(name, spec) {
    if (!spec) return null;
    const state = await this.#resolve(spec, await this.#read(name));
    const secrets = spec.fields.filter((f) => f.type === 'secret').map((f) => state.values[f.key]).filter(hasValue);
    return { ...state, secrets };
  }

  async describe(name, spec) {
    const stored = await this.#read(name);
    const { values, missing, invalid, tooLarge } = await this.#resolve(spec, stored);
    return { fields: spec.fields.map((field) => field.type === 'secret'
      ? { ...field, hasValue: Object.hasOwn(values, field.key), unreadable: invalid.includes(field.key) }
      : {
        ...field, value: Object.hasOwn(values, field.key) ? values[field.key] : null,
        invalid: invalid.includes(field.key), overridden: Boolean(resolveField(field, stored)),
      }), missing, invalid, tooLarge };
  }

  async save(name, spec, changes) {
    if (!isObject(changes)) throw new Error('配置变更格式无效。');
    const definitions = new Map(spec.fields.map((field) => [field.key, field]));
    const current = await this.#read(name);
    const next = Object.assign(Object.create(null), Object.fromEntries(
      Object.entries(current).filter(([key, item]) => definitions.has(key) && definitions.get(key).type === item?.type)
    ));
    for (const [key, input] of Object.entries(changes)) {
      const field = definitions.get(key);
      if (!field) throw new Error('配置字段已变更，请刷新后重试。');
      // 空密钥输入保留原值。null 表示明确清除，其他类型的空输入恢复默认值。
      if (field.type === 'secret' && typeof input === 'string' && !input.trim()) continue;
      const value = validateValue(field, input);
      if (!hasValue(value)) delete next[key];
      else if (field.type === 'secret') {
        if (!(await this.safeStorage.isAsyncEncryptionAvailable())) throw new Error('系统密钥加密不可用。');
        const encrypted = (await this.safeStorage.encryptStringAsync(value)).toString('base64');
        next[key] = { type: field.type, encrypted };
      } else {
        next[key] = { type: field.type, value };
      }
    }
    if ((await this.#resolve(spec, next)).tooLarge) throw new Error('插件配置超过大小限制。');
    await fs.mkdir(this.directory, { recursive: true });
    const file = this.file(name);
    const temporary = `${file}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ version: 1, fields: next }, null, 2) + '\n', { mode: 0o600 });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }
}
