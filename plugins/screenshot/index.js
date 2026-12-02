import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

const execFileAsync = promisify(execFile);

// MCP 全屏截图、裁剪和图钉使用 Windows 平台实现，经宿主逐工具检查权限。
const SHOTS_DIR = path.join(os.homedir(), '.ztool', 'screenshots');

const CAPTURE_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.X, $b.Y, 0, 0, $b.Size)
$bmp.Save($env:SHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output ("size=" + $b.Width + "x" + $b.Height)
`;

const CROP_SCRIPT = `
Add-Type -AssemblyName System.Drawing
$src = New-Object System.Drawing.Bitmap($env:CROP_SRC)
$rect = New-Object System.Drawing.Rectangle([int]$env:CROP_X, [int]$env:CROP_Y, [int]$env:CROP_W, [int]$env:CROP_H)
$bmp = $src.Clone($rect, $src.PixelFormat)
$bmp.Save($env:CROP_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose(); $src.Dispose()
Write-Output ok
`;

// 图钉：无边框置顶 WinForms 窗口；左键拖动移动，双击或 Esc 关闭
const PIN_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile($env:PIN_PATH)
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$maxW = [int]($wa.Width * 0.45)
$scale = [Math]::Min(1.0, $maxW / $img.Width)
$w = [int]($img.Width * $scale); $h = [int]($img.Height * $scale)
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.ClientSize = New-Object System.Drawing.Size($w, $h)
$form.Padding = New-Object System.Windows.Forms.Padding(2)
$form.BackColor = [System.Drawing.Color]::White
$x = [int]$env:PIN_X; $y = [int]$env:PIN_Y
if ($x -lt 0) { $x = $wa.X + [int](($wa.Width - $w) / 2) }
if ($y -lt 0) { $y = $wa.Y + [int](($wa.Height - $h) / 2) }
$form.Location = New-Object System.Drawing.Point($x, $y)
$pb = New-Object System.Windows.Forms.PictureBox
$pb.Dock = [System.Windows.Forms.DockStyle]::Fill
$pb.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::Zoom
$pb.Image = $img
$form.Controls.Add($pb)
$script:dragging = $false
$pb.Add_MouseDown({
  $script:dragging = $true
  $script:cur = [System.Windows.Forms.Cursor]::Position
  $script:loc = $form.Location
})
$pb.Add_MouseMove({
  if ($script:dragging) {
    $c = [System.Windows.Forms.Cursor]::Position
    $form.Location = New-Object System.Drawing.Point(($script:loc.X + $c.X - $script:cur.X), ($script:loc.Y + $c.Y - $script:cur.Y))
  }
})
$pb.Add_MouseUp({ $script:dragging = $false })
$pb.Add_DoubleClick({ $form.Close() })
$form.KeyPreview = $true
$form.Add_KeyDown({ if ($_.KeyCode -eq [System.Windows.Forms.Keys]::Escape) { $form.Close() } })
$form.Add_FormClosed({ $img.Dispose() })
[System.Windows.Forms.Application]::Run($form)
`;

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();

async function captureScreen() {
  await fs.mkdir(SHOTS_DIR, { recursive: true });
  const out = path.join(SHOTS_DIR, `shot-${stamp()}.png`);
  await fs.writeFile(out, '', { flag: 'wx' });
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-Command', CAPTURE_SCRIPT],
      { env: { ...process.env, SHOT_PATH: out }, windowsHide: true, timeout: 30_000 }
    );
    const size = /size=(\d+x\d+)/.exec(stdout)?.[1] || '未知';
    await verifyImage(out);
    return { text: `已截屏保存到 ${out}（${size}）。打开「桌面截图」插件可裁剪或 Pin 到桌面。`, imagePath: out };
  } catch (err) {
    await fs.unlink(out).catch(() => {});
    throw err;
  }
}

async function verifyImage(file) {
  if (!(await fs.stat(file)).size) throw new Error('图像写入失败。');
}

async function cropImage({ imagePath, x, y, width, height }) {
  const src = path.resolve(imagePath);
  await fs.access(src);
  await fs.mkdir(SHOTS_DIR, { recursive: true });
  const out = path.join(SHOTS_DIR, `crop-${stamp()}.png`);
  await fs.writeFile(out, '', { flag: 'wx' });
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', CROP_SCRIPT], {
      env: {
        ...process.env,
        CROP_SRC: src,
        CROP_OUT: out,
        CROP_X: String(Math.max(0, Math.round(x))),
        CROP_Y: String(Math.max(0, Math.round(y))),
        CROP_W: String(Math.max(1, Math.round(width))),
        CROP_H: String(Math.max(1, Math.round(height))),
      },
      windowsHide: true,
      timeout: 30_000,
    });
    await verifyImage(out);
    return out;
  } catch (err) {
    await fs.unlink(out).catch(() => {});
    throw err;
  }
}

const pins = new Set();

async function pinImage({ imagePath, x, y }) {
  const abs = path.resolve(imagePath);
  const child = spawn(
    'powershell.exe',
    ['-STA', '-NoProfile', '-WindowStyle', 'Hidden', '-Command', PIN_SCRIPT],
    {
      env: {
        ...process.env,
        PIN_PATH: abs,
        PIN_X: String(x ?? -1),
        PIN_Y: String(y ?? -1),
      },
      // 注意：不能用 detached —— Windows 下它会加 DETACHED_PROCESS（无控制台），
      // powershell.exe 是控制台子系统程序，会静默立即退出。
      // 不用 detached 子进程也不会随父进程退出，图钉仍可长存。
      stdio: 'ignore',
      windowsHide: true,
    }
  );
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  pins.add(child);
  child.once('exit', () => pins.delete(child));
  return `已 Pin 到桌面（双击或 Esc 关闭，左键拖动移动）: ${abs}`;
}

function closeAllPins() {
  let closed = 0;
  for (const pin of pins) if (pin.kill()) closed++;
  pins.clear();
  return `已关闭 ${closed} 个图钉窗口`;
}

process.stdin.once('end', closeAllPins);
process.once('exit', closeAllPins);

const server = new McpServer({ name: 'screenshot', version: '0.1.0' });
const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (err) => ({ content: [{ type: 'text', text: `失败: ${err.message}` }], isError: true });

server.tool(
  'capture_screen',
  '截取整个屏幕（含所有显示器），保存为 PNG 并返回路径',
  {},
  async () => {
    try {
      const result = await captureScreen();
      return { ...ok(result.text), structuredContent: { imagePath: result.imagePath } };
    } catch (err) {
      return fail(err);
    }
  }
);

server.tool(
  'capture_region',
  '交互式截图（截屏）：弹出全屏遮罩，拖拽框选区域或单击选窗口，支持矩形/椭圆/箭头/画笔/马赛克/文字标注，Enter 复制、可保存，Esc 取消',
  {},
  async () => ({
    content: [{ type: 'text', text: '已打开截屏遮罩：拖拽框选 / 单击选窗口 / Enter 复制 / Esc 取消' }],
    // MCP 标准 structuredContent 承载平台指令：由 app 主进程打开本插件的遮罩窗口
    structuredContent: { ztool: { openWindow: { url: 'overlay.html', mode: 'overlay' } } },
  })
);

server.tool(
  'crop_image',
  '按矩形选区裁剪图片，返回裁剪后的新文件路径',
  {
    imagePath: z.string().describe('源图片路径'),
    x: z.number().describe('选区左上角 x（像素）'),
    y: z.number().describe('选区左上角 y（像素）'),
    width: z.number().describe('选区宽度（像素）'),
    height: z.number().describe('选区高度（像素）'),
  },
  async (args) => {
    try {
      return ok(await cropImage(args));
    } catch (err) {
      return fail(err);
    }
  }
);

server.tool(
  'pin_image',
  '把图片 Pin 成桌面置顶图钉窗口：无边框、总在最前、可拖动、双击或 Esc 关闭',
  {
    imagePath: z.string().describe('要 Pin 的图片路径'),
    x: z.number().optional().describe('窗口左上角 x，不传则居中'),
    y: z.number().optional().describe('窗口左上角 y，不传则居中'),
  },
  async (args) => {
    try {
      await fs.access(path.resolve(args.imagePath));
      return ok(await pinImage(args));
    } catch (err) {
      return fail(err);
    }
  }
);

server.tool('close_all_pins', '关闭本插件创建的所有图钉窗口', {}, async () => ok(closeAllPins()));

await server.connect(new StdioServerTransport());
