import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const CATEGORIES = [
  { name: '图片', exts: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'heic', 'svg', 'ico', 'tif', 'tiff'] },
  { name: '文档', exts: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'rtf'] },
  { name: '压缩包', exts: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'] },
  { name: '安装包', exts: ['exe', 'msi', 'msix', 'appx'] },
  { name: '代码', exts: ['js', 'ts', 'mjs', 'py', 'cs', 'java', 'c', 'cpp', 'h', 'go', 'rs', 'json', 'xml', 'yml', 'yaml', 'sh', 'bat', 'ps1', 'sql', 'ipynb'] },
  { name: '视频', exts: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm'] },
  { name: '音频', exts: ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'wma'] },
];

// 永远不动的文件
const SKIP_NAMES = new Set(['desktop.ini', 'thumbs.db']);
const SKIP_EXTS = new Set(['.lnk', '.url']);

function categoryOf(ext) {
  const e = ext.toLowerCase().replace(/^\./, '');
  return CATEGORIES.find((c) => c.exts.includes(e))?.name || '其他';
}

/** OneDrive 接管桌面时真实桌面在 OneDrive\Desktop，优先探测 */
async function getDesktopDir() {
  const candidates = [];
  if (process.env.OneDrive) candidates.push(path.join(process.env.OneDrive, 'Desktop'));
  candidates.push(path.join(os.homedir(), 'Desktop'));
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch (err) {
      if (err.code === 'EACCES') throw err; // 权限拒绝要穿透，不能吞成"找不到"
    }
  }
  throw new Error('找不到桌面目录');
}

async function uniquePath(target) {
  try {
    await fs.access(target);
  } catch {
    return target; // 不存在，可直接用
  }
  const { dir, name, ext } = path.parse(target);
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(dir, `${name} (${i})${ext}`);
    try {
      await fs.access(candidate);
    } catch {
      return candidate;
    }
  }
  throw new Error(`无法为重名文件生成新名字: ${target}`);
}

async function tidyDesktop({ dryRun = false } = {}) {
  const desktop = await getDesktopDir();
  const entries = await fs.readdir(desktop, { withFileTypes: true });

  const plan = new Map(); // category -> [fileName, ...]
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (SKIP_NAMES.has(ent.name.toLowerCase()) || SKIP_EXTS.has(ext)) continue;
    const cat = categoryOf(ext);
    if (!plan.has(cat)) plan.set(cat, []);
    plan.get(cat).push(ent.name);
  }

  const total = [...plan.values()].reduce((n, files) => n + files.length, 0);
  if (total === 0) return `桌面很干净，没有需要整理的文件。（桌面: ${desktop}）`;

  const lines = [];
  const errors = [];
  for (const [cat, files] of plan) {
    const targetDir = path.join(desktop, cat);
    if (dryRun) {
      lines.push(`${cat}/  ← ${files.length} 个文件: ${files.join(', ')}`);
      continue;
    }
    await fs.mkdir(targetDir, { recursive: true });
    const moved = [];
    for (const f of files) {
      const src = path.join(desktop, f);
      try {
        const dest = await uniquePath(path.join(targetDir, f));
        await fs.rename(src, dest);
        moved.push(f);
      } catch (err) {
        errors.push(`${f}: ${err.message}`);
      }
    }
    if (moved.length) lines.push(`${cat}/  ← ${moved.length} 个文件: ${moved.join(', ')}`);
  }

  const head = dryRun
    ? `【预演，未实际移动】共 ${total} 个文件待整理（桌面: ${desktop}）：`
    : `已整理 ${total} 个文件（桌面: ${desktop}）：`;
  return [head, ...lines, ...(errors.length ? ['部分文件失败:', ...errors] : [])].join('\n');
}

const server = new McpServer({ name: 'desktop-tidy', version: '0.1.0' });

server.tool(
  'tidy_desktop',
  '把桌面上散落的文件按类型（图片/文档/压缩包/安装包/代码/视频/音频/其他）归档到桌面的分类文件夹里。快捷方式和系统文件不会被动。',
  {
    dryRun: z
      .boolean()
      .optional()
      .describe('为 true 时只列出将要执行的整理计划，不实际移动文件'),
  },
  async ({ dryRun }) => {
    try {
      const text = await tidyDesktop({ dryRun: Boolean(dryRun) });
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `整理桌面失败: ${err.message}` }], isError: true };
    }
  }
);

await server.connect(new StdioServerTransport());
