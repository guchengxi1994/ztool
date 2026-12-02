// 插件链路测试：拉起插件进程 -> 聚合工具 -> 安全调用（不动真实壁纸/桌面文件）
// 用法: npm run test:plugins
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PluginHost } from '../app/src/lib/mcp-host.js';
import { matchTool, extractArgs } from '../app/src/lib/router.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const host = new PluginHost({ pluginsDir: path.join(root, 'plugins'), log: console });

let failed = false;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? '✓' : '✗'} ${name} ${detail}`);
  if (!cond) failed = true;
};

console.log('== 1. 初始化插件宿主 ==');
await host.init();
const tools = host.getTools();
check('加载了至少 2 个插件', host.plugins.size >= 2, `实际 ${host.plugins.size}`);
check(
  '包含 set_wallpaper 和 tidy_desktop',
  tools.some((t) => t.fullName.endsWith('set_wallpaper')) &&
    tools.some((t) => t.fullName.endsWith('tidy_desktop')),
  tools.map((t) => t.fullName).join(', ')
);

console.log('\n== 1b. list_images（只读，列系统图片目录）==');
const listTool = tools.find((t) => t.fullName.endsWith('list_images'));
check('wallpaper 暴露了 list_images', Boolean(listTool));
if (listTool) {
  const listRes = await host.callTool(listTool.fullName, {});
  let parsed = null;
  try {
    parsed = JSON.parse(listRes.text);
  } catch { /* 目录不存在等情况 */ }
  check('list_images 返回可解析结果', listRes.ok && (Array.isArray(parsed) || /失败/.test(listRes.text)),
    Array.isArray(parsed) ? `${parsed.length} 张图片` : listRes.text);
}

console.log('\n== 1c. screenshot：截屏 + 裁剪（只写临时产物，测完清理；不 Pin）==');
const capTool = tools.find((t) => t.fullName.endsWith('capture_screen'));
check('screenshot 暴露了 capture_screen', Boolean(capTool));
if (capTool) {
  const capRes = await host.callTool(capTool.fullName, {});
  const shotPath = /([A-Za-z]:[^\s（]+\.png)/.exec(capRes.text)?.[1];
  check('截屏成功', capRes.ok && Boolean(shotPath), shotPath || capRes.text);
  if (shotPath) {
    const cropTool = tools.find((t) => t.fullName.endsWith('crop_image'));
    const cropRes = await host.callTool(cropTool.fullName, {
      imagePath: shotPath, x: 0, y: 0, width: 64, height: 64,
    });
    check('裁剪成功', cropRes.ok, cropRes.text);
    // 清理测试产物
    const fs = await import('node:fs/promises');
    for (const p of [shotPath, cropRes.ok ? cropRes.text.trim() : null]) {
      if (p) await fs.rm(p, { force: true }).catch(() => {});
    }
  }
}

console.log('\n== 2. 调用 set_wallpaper（故意传不存在的路径，应安全报错）==');
const wpTool = tools.find((t) => t.fullName.endsWith('set_wallpaper'));
const wpRes = await host.callTool(wpTool.fullName, { imagePath: 'C:\\__ztool_test__\\nope.jpg' });
check('返回失败但进程正常', wpRes.ok === false && /不存在/.test(wpRes.text), wpRes.text);

console.log('\n== 3. 调用 tidy_desktop（dryRun=true，只预演不移动）==');
const tidyTool = tools.find((t) => t.fullName.endsWith('tidy_desktop'));
const tidyRes = await host.callTool(tidyTool.fullName, { dryRun: true });
check('预演成功', tidyRes.ok === true);
console.log('--- 预演输出 ---\n' + tidyRes.text + '\n----------------');

console.log('== 4. 离线关键词匹配（不执行，只看选中哪个工具）==');
const cases = [
  ['把壁纸换成 D:\\pics\\a.jpg', 'set_wallpaper'],
  ['帮我整理一下桌面', 'tidy_desktop'],
];
for (const [text, expect] of cases) {
  const m = matchTool(text, tools);
  check(`"${text}" -> ${expect}`, m?.fullName.endsWith(expect), `实际 ${m?.fullName ?? 'null'}`);
  if (m) console.log('   抽取参数:', JSON.stringify(extractArgs(text, m.inputSchema)));
}

await host.shutdown();
console.log(failed ? '\n存在失败项 ✗' : '\n全部通过 ✓');
process.exit(failed ? 1 : 0);
