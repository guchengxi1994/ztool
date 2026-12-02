// 图钉实机演示：截屏 -> Pin 到桌面 -> 截屏留证 -> 自动关闭图钉
// 用法: node scripts/demo-pin.mjs
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PluginHost } from '../app/src/lib/mcp-host.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const host = new PluginHost({ pluginsDir: path.join(root, 'plugins'), log: console });

await host.init();
const cap = await host.callTool('screenshot__capture_screen', {});
const shot = /([A-Za-z]:[^\s（]+\.png)/.exec(cap.text)?.[1];
if (!shot) {
  console.error(cap.text);
  process.exit(1);
}
console.log((await host.callTool('screenshot__pin_image', { imagePath: shot })).text);

await new Promise((r) => setTimeout(r, 3000));
const out = path.join(process.env.TEMP || '/tmp', 'ztool-pin-demo.png');
await execFileAsync('powershell.exe', [
  '-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save('${out.replace(/'/g, "''")}')`,
], { windowsHide: true });
console.log('留证截屏:', out);

console.log((await host.callTool('screenshot__close_all_pins', {})).text);
await new Promise((r) => setTimeout(r, 800)); // 等图钉进程释放文件句柄
await fs.rm(shot, { force: true }).catch(() => {});
await host.shutdown();
