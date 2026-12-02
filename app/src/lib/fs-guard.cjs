// 经 --require 注入，在常用 Node fs 路径操作前检查插件授权。
// 威胁模型：防误触/防隐私越界（诚实插件）。恶意插件可绕过（child_process/内部 binding），
// 那属 OS 沙箱（Phase 3）。Node 模块加载走内部 binding，不受 patch 影响。
const fs = require('node:fs');
const { allowedPath } = require('./fs-paths.cjs');
const { syncBuiltinESMExports } = require('node:module');

// 先留存原函数：guard 自身与快照热更新用原 fs
const o = {};
for (const k of Object.keys(fs)) if (typeof fs[k] === 'function') o[k] = fs[k];
const op = {};
for (const k of Object.keys(fs.promises)) if (typeof fs.promises[k] === 'function') op[k] = fs.promises[k];

let grants = { read: [], write: [] };
try {
  grants = JSON.parse(process.env.ZTOOL_FS_GRANTS || '{"read":[],"write":[]}');
} catch { /* 空 grants = 全拒 */ }

const ownDirectory = [process.env.ZTOOL_PLUGIN_DIR, process.env.ZTOOL_DEPENDENCIES].filter(Boolean);
const grantFile = process.env.ZTOOL_GRANT_FILE;

function check(p, mode) {
  if (grantFile) {
    try {
      grants = JSON.parse(o.readFileSync(grantFile, 'utf8'));
    } catch {
      grants = {};
    }
  }
  const read = Array.isArray(grants?.read) ? grants.read : [];
  const write = Array.isArray(grants?.write) ? grants.write : [];
  const bases = mode === 'write'
    ? write
    : [...read, ...ownDirectory];
  if (allowedPath(p, bases)) return;
  const err = new Error(`ztool fs-guard: 路径未授权(${mode}): ${p}（设置 → 插件权限 可授权文件夹）`);
  err.code = 'EACCES';
  throw err;
}

const writeFlags = (flags) => typeof flags === 'number'
  ? Boolean(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND))
  : /[wa+]/.test(String(flags ?? 'r'));

function checkOpen(p, flags) {
  if (writeFlags(flags)) check(p, 'write');
  const readable = typeof flags === 'number' ? !(flags & fs.constants.O_WRONLY) : /[r+]/.test(flags ?? 'r');
  if (readable) check(p, 'read');
}

// [函数名, 模式, 双路径处理]
const READ = ['readFile', 'readdir', 'stat', 'lstat', 'statfs', 'access', 'opendir', 'realpath', 'readlink', 'exists', 'watch', 'watchFile', 'openAsBlob'];
const WRITE = ['writeFile', 'appendFile', 'unlink', 'rm', 'rmdir', 'mkdir', 'truncate', 'chmod', 'chown', 'utimes', 'lchmod', 'lchown', 'lutimes'];
const DUAL_WRITE = ['rename'];
const COPY = ['copyFile'];

function patch(target, orig, name, mode) {
  const fn = orig[name];
  if (!fn) return;
  const checked = function (p, ...rest) {
    check(p, mode);
    return fn.call(this, p, ...rest);
  };
  target[name] = target === fs.promises && name !== 'watch'
    ? async function (...args) { return checked.apply(this, args); }
    : checked;
}

for (const name of READ) {
  patch(fs, o, name, 'read');
  patch(fs, o, name + 'Sync', 'read');
  patch(fs.promises, op, name, 'read');
}
for (const name of WRITE) {
  patch(fs, o, name, 'write');
  patch(fs, o, name + 'Sync', 'write');
  patch(fs.promises, op, name, 'write');
}
for (const name of DUAL_WRITE) {
  const fn = o[name], fnp = op[name];
  fs[name] = function (a, b, ...r) { check(a, 'write'); check(b, 'write'); return fn.call(this, a, b, ...r); };
  fs[name + 'Sync'] = function (a, b, ...r) { check(a, 'write'); check(b, 'write'); return o[name + 'Sync'].call(this, a, b, ...r); };
  fs.promises[name] = async function (a, b, ...r) { check(a, 'write'); check(b, 'write'); return fnp.call(this, a, b, ...r); };
}
for (const name of COPY) {
  const fn = o[name], fnp = op[name];
  fs[name] = function (a, b, ...r) { check(a, 'read'); check(b, 'write'); return fn.call(this, a, b, ...r); };
  fs[name + 'Sync'] = function (a, b, ...r) { check(a, 'read'); check(b, 'write'); return o[name + 'Sync'].call(this, a, b, ...r); };
  fs.promises[name] = async function (a, b, ...r) { check(a, 'read'); check(b, 'write'); return fnp.call(this, a, b, ...r); };
}
// 递归复制的子路径需要逐个验证，硬链接需要 OS 级文件身份约束。
for (const method of ['cp', 'cpSync', 'link', 'linkSync']) {
  const unsupported = () => { throw Object.assign(new Error('ztool fs-guard: 请逐文件使用 copyFile'), { code: 'EACCES' }); };
  if (o[method]) fs[method] = unsupported;
  if (op[method]) fs.promises[method] = async () => unsupported();
}
for (const method of ['symlink', 'symlinkSync']) {
  fs[method] = function (target, link, ...rest) { check(link, 'write'); return o[method].call(this, target, link, ...rest); };
}
fs.promises.symlink = async function (target, link, ...rest) { check(link, 'write'); return op.symlink.call(this, target, link, ...rest); };
for (const method of ['mkdtemp', 'mkdtempSync', 'mkdtempDisposable', 'mkdtempDisposableSync']) {
  for (const [target, orig] of [[fs, o], [fs.promises, op]]) {
    if (!orig[method]) continue;
    const checked = (prefix, ...rest) => {
      // 实际创建的是 prefix 加随机后缀，不能把授权目录本身当作前缀。
      check(String(prefix) + 'XXXXXX', 'write');
      return orig[method].call(target, prefix, ...rest);
    };
    target[method] = target === fs.promises ? async (...args) => checked(...args) : checked;
  }
}
for (const method of ['realpath', 'realpathSync']) {
  fs[method].native = function (p, ...rest) { check(p, 'read'); return o[method].native(p, ...rest); };
}
// open / createStream 按 flags 判读写
for (const [target, orig] of [[fs, o], [fs.promises, op]]) {
  const openFn = orig.open;
  const guardOpen = function (p, flags, ...rest) {
    checkOpen(p, flags);
    return openFn.call(this, p, flags, ...rest);
  };
  target.open = target === fs.promises ? async function (...args) { return guardOpen.apply(this, args); } : guardOpen;
}
const openSync = o.openSync;
fs.openSync = function (p, flags, ...rest) {
  checkOpen(p, flags);
  return openSync.call(this, p, flags, ...rest);
};
const crs = o.createReadStream, cws = o.createWriteStream;
fs.createReadStream = function (p, opts, ...rest) {
  check(p, 'read');
  checkOpen(p, opts?.flags ?? 'r');
  return crs.call(this, p, opts, ...rest);
};
fs.createWriteStream = function (p, opts, ...rest) {
  check(p, 'write');
  checkOpen(p, opts?.flags ?? 'w');
  return cws.call(this, p, opts, ...rest);
};

// ESM 命名导入与 CommonJS 使用同一套检查。
syncBuiltinESMExports();
