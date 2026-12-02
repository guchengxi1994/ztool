// 微信级截屏实机验证（需 app 已带 ZTOOL_OPEN_WINDOW=screenshot:overlay.html 启动）：
// 模拟拖拽框选 -> Enter 复制 -> 校验剪贴板图片尺寸
// 用法: node scripts/demo-region.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const T = process.env.TEMP || '/tmp';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 清空剪贴板，避免旧图造成假阳性
await execFileAsync('powershell.exe', ['-STA', '-NoProfile', '-Command',
  'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear()'],
  { windowsHide: true, timeout: 10_000 });
await sleep(2500); // 等遮罩加载 + 截屏拼接

const drag = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class M { [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e); }
'@
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(400, 300)
Start-Sleep -Milliseconds 200
[M]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 200
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(800, 520)
Start-Sleep -Milliseconds 400
[M]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
`;
await execFileAsync('powershell.exe', ['-NoProfile', '-Command', drag], { windowsHide: true, timeout: 20_000 });
await sleep(600); // 进入编辑态

// 编辑态留证（工具栏可见）
await execFileAsync('powershell.exe', ['-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save('${path.join(T, 'ztool-overlay-edit.png').replace(/'/g, "''")}')`],
  { windowsHide: true, timeout: 15_000 });
console.log('编辑态留证:', path.join(T, 'ztool-overlay-edit.png'));

// 自动复制验证：尚未按 Enter，剪贴板应已有选区图
const pre = path.join(T, 'ztool-clip-pre.png');
await execFileAsync('powershell.exe', ['-STA', '-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms; $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { $img.Save('${pre.replace(/'/g, "''")}'); Write-Output ('size=' + $img.Width + 'x' + $img.Height) } else { Write-Output 'no-image' }`],
  { windowsHide: true, timeout: 10_000 }).then(({ stdout }) => console.log('自动复制(Enter 前):', stdout.trim()));
await fs.rm(pre, { force: true }).catch(() => {});

// Enter = 复制并关闭
await execFileAsync('powershell.exe', ['-NoProfile', '-Command',
  "(New-Object -ComObject WScript.Shell).SendKeys('{ENTER}')"], { windowsHide: true, timeout: 10_000 });
await sleep(800);

const clip = path.join(T, 'ztool-clip-check.png');
await execFileAsync('powershell.exe', ['-STA', '-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms; $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { $img.Save('${clip.replace(/'/g, "''")}'); Write-Output ('size=' + $img.Width + 'x' + $img.Height) } else { Write-Output 'no-image' }`],
  { windowsHide: true, timeout: 10_000 }).then(({ stdout }) => console.log('剪贴板:', stdout.trim()));

const buf = await fs.readFile(clip).catch(() => null);
if (buf) {
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  console.log(`剪贴板图片尺寸: ${w}x${h}（期望 400x220）`, w === 400 && h === 220 ? '✓' : '✗');
  await fs.rm(clip, { force: true });
} else {
  console.log('剪贴板无图片 ✗');
}
