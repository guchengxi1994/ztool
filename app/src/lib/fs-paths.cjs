const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const realpath = fs.realpathSync.native;
const lstat = fs.lstatSync;

function contains(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function absolute(value) {
  if (value instanceof URL) value = fileURLToPath(value);
  if (Buffer.isBuffer(value)) value = value.toString();
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('无效路径');
  if (process.platform === 'win32') {
    if (/^[\\/]{2}[?.][\\/]/.test(value)) throw new Error('不支持设备路径');
    const withoutDrive = value.replace(/^[a-z]:/i, '');
    if (withoutDrive.includes(':')) throw new Error('不支持备用数据流路径');
  }
  return path.resolve(value);
}

// 创建文件时目标可能还不存在。解析最近的现存父目录，遇到无法解析的链接时拒绝。
function canonical(target) {
  try {
    return realpath(target);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    try {
      lstat(target);
    } catch (missing) {
      const parent = path.dirname(target);
      if (missing.code === 'ENOENT' && parent !== target) {
        return path.join(canonical(parent), path.basename(target));
      }
      throw missing;
    }
    throw err;
  }
}

function allowedPath(value, roots) {
  try {
    const target = absolute(value);
    const resolved = canonical(target);
    for (const root of roots) {
      try {
        const base = absolute(root);
        const realBase = canonical(base);
        if ((contains(base, target) || contains(realBase, target)) && contains(realBase, resolved)) return resolved;
      } catch {
        // 某个目录不可用时，继续检查其他授权。
      }
    }
  } catch {
    // 无法解析的目标不在授权范围内。
  }
  return null;
}

module.exports = { allowedPath, contains };
