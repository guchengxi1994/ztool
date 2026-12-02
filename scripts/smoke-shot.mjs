// 窗口级冒烟截屏编排器：启动 app（ZTOOL_SHOT 自截 capturePage）→ 等图 → 退出。
// 不截桌面、不模拟按键。用法:
//   node scripts/smoke-shot.mjs out.png                 # 工作台
//   ZTOOL_VIEW=plugins node scripts/smoke-shot.mjs out.png
//   ZTOOL_SETTINGS=desktop-tidy node scripts/smoke-shot.mjs out.png
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const out = path.resolve(process.argv[2] || path.join(process.env.TEMP || '/tmp', 'ztool-window.png'));
await fs.rm(out, { force: true });

// 单实例锁：先清掉旧实例（仅限冒烟自启的实例场景）
await execFileAsync('taskkill', ['/F', '/IM', 'electron.exe']).catch(() => {});
await new Promise((r) => setTimeout(r, 2000)); // 等单实例锁释放

const child = spawn('npm.cmd', ['start'], {
  env: { ...process.env, ZTOOL_SHOT: out },
  stdio: 'ignore',
  detached: true,
  windowsHide: true,
  shell: true, // Node 安全策略：.cmd 必须经 shell
});
child.unref();

const deadline = Date.now() + 45_000;
while (Date.now() < deadline) {
  try {
    const st = await fs.stat(out);
    if (st.size > 0) break;
  } catch { /* 还没写出 */ }
  await new Promise((r) => setTimeout(r, 500));
}
await execFileAsync('taskkill', ['/F', '/IM', 'electron.exe']).catch(() => {});
try {
  const st = await fs.stat(out);
  console.log(`saved=${out} bytes=${st.size}`);
} catch {
  console.log('no-shot（45s 内未产出，查 app 日志）');
  process.exit(1);
}
