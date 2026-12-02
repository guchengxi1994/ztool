import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);

// 通过 Win32 SystemParametersInfoW 设置壁纸；路径经环境变量传入，避免引号注入
const PS_SCRIPT = `
$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class NativeWallpaper {
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern int SystemParametersInfo(uint uiAction, uint uiParam, string pvParam, uint fWinIni);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  public static extern int SystemParametersInfoGet(uint uiAction, uint uiParam, StringBuilder pvParam, uint fWinIni);
}
'@
Add-Type -TypeDefinition $src
$p = $env:WP_PATH
$r = [NativeWallpaper]::SystemParametersInfo(20, 0, $p, 3)
$sb = New-Object System.Text.StringBuilder 512
[NativeWallpaper]::SystemParametersInfoGet(115, 512, $sb, 0) | Out-Null
Write-Output ("set=" + $r)
Write-Output ("current=" + $sb.ToString())
`;

const SUPPORTED_EXT = new Set(['.jpg', '.jpeg', '.png', '.bmp']);
const { thumbnailLimit = 60 } = JSON.parse(process.env.ZTOOL_PLUGIN_CONFIG || '{}');

async function setWallpaper(imagePath) {
  const abs = path.resolve(imagePath);
  let stat;
  try {
    stat = await fs.stat(abs);
  } catch (err) {
    if (err.code === 'EACCES') throw err;
    throw new Error(`图片不存在: ${abs}`);
  }
  if (!stat.isFile()) throw new Error(`不是文件: ${abs}`);
  const ext = path.extname(abs).toLowerCase();
  if (!SUPPORTED_EXT.has(ext)) {
    throw new Error(`暂不支持 ${ext} 格式，请用 jpg/png/bmp（可先转换格式）`);
  }

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
    { env: { ...process.env, WP_PATH: abs }, windowsHide: true, timeout: 30_000 }
  );

  const setResult = /set=(\d+)/.exec(stdout)?.[1];
  const current = /current=(.*)/.exec(stdout)?.[1]?.trim();
  if (setResult !== '1') {
    throw new Error(`SystemParametersInfo 返回 ${setResult ?? '未知'}，设置可能失败`);
  }
  const verified = current && path.resolve(current) === abs;
  return `壁纸已设置为: ${abs}${verified ? '' : `（系统当前值: ${current || '未读到'}）`}`;
}

const server = new McpServer({ name: 'wallpaper', version: '0.1.0' });

server.tool(
  'set_wallpaper',
  '把指定的本地图片设置为 Windows 桌面壁纸',
  { imagePath: z.string().describe('图片的绝对路径，支持 jpg/png/bmp') },
  async ({ imagePath }) => {
    try {
      const text = await setWallpaper(imagePath);
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `设置壁纸失败: ${err.message}` }], isError: true };
    }
  }
);

// 供插件 UI 列缩略图用：只读操作，返回 JSON 数组字符串
server.tool(
  'list_images',
  '列出指定文件夹（默认系统图片目录）中可用作壁纸的图片，按修改时间倒序，返回 JSON 数组字符串',
  { folder: z.string().optional().describe('文件夹路径，不传则用系统图片目录') },
  async ({ folder }) => {
    try {
      const dir = folder ? path.resolve(folder) : path.join(os.homedir(), 'Pictures');
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'EACCES') throw err; // 权限拒绝穿透，供 UI 触发 JIT 申请
        throw new Error(`文件夹不存在: ${dir}`);
      }
      const files = [];
      for (const ent of entries) {
        if (!ent.isFile() || !SUPPORTED_EXT.has(path.extname(ent.name).toLowerCase())) continue;
        const full = path.join(dir, ent.name);
        const st = await fs.stat(full).catch(() => null);
        if (st) files.push({ p: full, t: st.mtimeMs });
      }
      files.sort((a, b) => b.t - a.t);
      return { content: [{ type: 'text', text: JSON.stringify(files.slice(0, thumbnailLimit).map((f) => f.p)) }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `列出图片失败: ${err.message}` }], isError: true };
    }
  }
);

await server.connect(new StdioServerTransport());
