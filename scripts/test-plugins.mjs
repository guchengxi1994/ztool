// 插件链路测试：拉起插件进程 -> 聚合工具 -> 安全调用（不动真实壁纸/桌面文件）
// 用法: npm run test:plugins
import path from 'node:path';
import fs from 'node:fs/promises';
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

console.log('\n== 5. 权限中间件：拒绝路径 / hash 重申请 / scope 粒度 ==');
const { PermissionStore, manifestHash } = await import('../app/src/lib/permissions.js');
const os = await import('node:os');
const tmpFile = path.join(os.tmpdir(), `ztool-perm-test-${Date.now()}.json`);
const store = new PermissionStore(tmpFile);
await store.load();
const manifest = { name: 'demo', version: '0.1.0', permissions: ['screen:capture', 'clipboard:write'] };
check('未同意 => 插件级拒绝', store.pluginAllowed('demo', manifest) === false);
check('未同意 => scope 拒绝', store.scopeAllowed('demo', 'screen:capture', manifest) === false);
check('未声明的 scope 拒绝', store.scopeAllowed('demo', 'fs:write', manifest) === false);
await store.decide('demo', manifest, true);
check('同意后放行', store.pluginAllowed('demo', manifest) && store.scopeAllowed('demo', 'screen:capture', manifest));
await store.setScope('demo', 'screen:capture', false, manifest);
check('单 scope 撤销生效', !store.scopeAllowed('demo', 'screen:capture', manifest) && store.scopeAllowed('demo', 'clipboard:write', manifest));
check('manifest 变更 => 需重新申请', store.needsConsent({ ...manifest, permissions: [...manifest.permissions, 'fs:write'] }));
const legacy = { name: 'legacy', permissions: [] };
check('无权限声明也要启用确认', !store.pluginAllowed('legacy', legacy));
await store.disclose(legacy, true);
check('启用后无权限工具可运行', store.pluginAllowed('legacy', legacy));
const changed = { ...manifest, version: '0.2.0' };
check('旧授权不能用于新版本', !store.scopeAllowed('demo', 'clipboard:write', changed));
check('设置无法授予未声明权限', !(await store.setScope('demo', 'fs:write', true, manifest)));
const folderPlugin = { name: 'folders', permissions: ['fs:pick:read'] };
await store.disclose(folderPlugin, true);
check('只启用插件不能直接取得目录授权', !(await store.addFolderGrant(folderPlugin, 'read', os.tmpdir())));
await store.setScope('folders', 'fs:pick:read', true, folderPlugin);
check('允许选择目录后可记录目录授权', await store.addFolderGrant(folderPlugin, 'read', os.tmpdir()));
check('导出已选目录', store.fsGrantsFor('folders', folderPlugin).read.includes(path.resolve(os.tmpdir())));
await store.setScope('folders', 'fs:pick:read', false, folderPlugin);
check('撤销目录选择权限后快照不再允许该目录', store.fsGrantsFor('folders', folderPlugin).read.length === 0);
const fs2 = await import('node:fs/promises');
await fs2.rm(tmpFile, { force: true });

console.log('\n== 6. support_platforms：跨平台插件可见但不可用 ==');
const { platformSupported } = await import('../app/src/lib/mcp-host.js');
check('声明含当前平台 => 支持', platformSupported({ support_platforms: [process.platform] }));
check('声明不含当前平台 => 不支持', !platformSupported({ support_platforms: [process.platform === 'darwin' ? 'win32' : 'darwin'] }));
check('省略声明 => 全平台', platformSupported({}));
const fixtureHost = new PluginHost({
  pluginsDir: path.join(root, 'scripts', 'fixtures'),
  log: { log() {}, warn() {}, error() {} },
});
await fixtureHost.init();
const fp = fixtureHost.getPlugins().find((p) => p.name === 'darwin-demo');
const expectUnsupported = process.platform !== 'darwin';
check('夹具插件平台态正确', fp.supported === !expectUnsupported, `supported=${fp.supported}`);
check('不支持平台 => 工具不进路由', fixtureHost.getTools().length === (expectUnsupported ? 0 : 1));
if (expectUnsupported) {
  const r = await fixtureHost.callTool('darwin_demo__ping', {});
  check('不支持平台 => 调用拒绝', !r.ok && /不支持当前平台/.test(r.text), r.text);
}
await fixtureHost.shutdown();

console.log('\n== 7. 文件夹级强制：fs-guard 子进程 + host 注入 ==');
const os2 = await import('node:os');
const { execFile: ef } = await import('node:child_process');
const { promisify: pr } = await import('node:util');
const efAsync = pr(ef);
const guardPath = path.join(root, 'app', 'src', 'lib', 'fs-guard.cjs');
const sandbox = path.join(os2.tmpdir(), `ztool-fs-guard-${Date.now()}`);
await fs.mkdir(sandbox, { recursive: true });
await fs.writeFile(path.join(sandbox, 'inside.txt'), 'ok');
// 注意不能放 tmpdir（guard 自动授权 tmp 读写）
const outside = path.join(root, `guard-test-outside-${Date.now()}.txt`);
await fs.writeFile(outside, 'secret');
const guardScript = `
const fs = require('node:fs');
const out = {};
try { out.inside = fs.readFileSync(process.env.ALLOWED_FILE, 'utf8'); } catch (e) { out.inside = e.code; }
try { fs.readFileSync(process.env.DENIED_FILE, 'utf8'); out.outside = 'LEAK'; } catch (e) { out.outside = e.code; }
try { fs.writeFileSync(process.env.DENIED_FILE, 'x'); out.write = 'LEAK'; } catch (e) { out.write = e.code; }
console.log(JSON.stringify(out));
`;
const { stdout: guardOut } = await efAsync(process.execPath, ['--require', guardPath, '-e', guardScript], {
  env: {
    ...process.env,
    ZTOOL_FS_GRANTS: JSON.stringify({ read: [sandbox], write: [] }),
    ZTOOL_PLUGIN_DIR: sandbox,
    ZTOOL_ROOT_DIR: root,
    ALLOWED_FILE: path.join(sandbox, 'inside.txt'),
    DENIED_FILE: outside,
  },
  timeout: 15_000,
});
const g = JSON.parse(guardOut.trim());
check('授权目录内可读', g.inside === 'ok', JSON.stringify(g));
check('未授权读被拦 EACCES', g.outside === 'EACCES');
check('未授权写被拦 EACCES', g.write === 'EACCES');
const junction = path.join(sandbox, 'outside-link');
await fs.symlink(root, junction, process.platform === 'win32' ? 'junction' : 'dir');
const snapshot = path.join(sandbox, 'test-grants.json');
await fs.writeFile(snapshot, JSON.stringify({ read: [sandbox], write: [sandbox] }));
const { stdout: linkedOut } = await efAsync(process.execPath, ['--require', guardPath, '--input-type=module', '-e', `
  import { readFile, writeFile } from 'node:fs/promises';
  import { openSync, constants } from 'node:fs';
  const code = async (task) => { try { await task(); return 'allowed'; } catch (err) { return err.code; } };
  const result = [await code(() => readFile(process.env.LINKED_FILE)),
    await code(() => writeFile(process.env.LINKED_NEW, 'test'))];
  await writeFile(process.env.ZTOOL_GRANT_FILE, JSON.stringify({ read: [process.env.ALLOWED_ROOT], write: [] }));
  result.push(await code(() => openSync(process.env.ALLOWED_FILE, constants.O_WRONLY)));
  console.log(JSON.stringify(result));
`], {
  env: { ...process.env, ZTOOL_GRANT_FILE: snapshot, ALLOWED_ROOT: sandbox,
    ALLOWED_FILE: path.join(sandbox, 'inside.txt'), LINKED_FILE: path.join(junction, path.basename(outside)),
    LINKED_NEW: path.join(junction, path.basename(outside) + '-new') },
  timeout: 15_000,
});
check('ESM 文件 API 拒绝链接越界、新建越界和撤销后的数字写入 flags', linkedOut.trim() === '["EACCES","EACCES","EACCES"]', linkedOut.trim());
await fs.unlink(junction);
await fs.rm(sandbox, { recursive: true, force: true });
await fs.rm(outside, { force: true });

// host 注入端到端：空 grants => tidy 读桌面被拦；给桌面 grants => 放行
const desktop = path.join(os2.homedir(), 'Desktop');
const guardedHost = new PluginHost({
  pluginsDir: path.join(root, 'plugins'),
  log: { log() {}, warn() {}, error() {} },
  guardPath,
  fsGrants: () => ({ read: [], write: [] }),
});
await guardedHost.init();
const denied = await guardedHost.callTool('desktop_tidy__tidy_desktop', { dryRun: true });
check('注入生效：空授权读桌面被拦', !denied.ok && /未授权/.test(denied.text), denied.text.slice(0, 80));
await guardedHost.shutdown();
const { fsScopePaths } = await import('../app/src/lib/permissions.js');
const grantedHost = new PluginHost({
  pluginsDir: path.join(root, 'plugins'),
  log: { log() {}, warn() {}, error() {} },
  guardPath,
  // 语义 scope 展开（含 OneDrive 候选），与真实授权快照同路径
  fsGrants: () => ({
    read: fsScopePaths('fs:read:desktop'),
    write: fsScopePaths('fs:write:desktop'),
  }),
});
await grantedHost.init();
const allowed = await grantedHost.callTool('desktop_tidy__tidy_desktop', { dryRun: true });
check('授予桌面后放行', allowed.ok, allowed.text.slice(0, 60));
await grantedHost.shutdown();

console.log('\n== 8. 热插拔：监听新增、更新与移除 ==');
await fs.mkdir(path.join(root, 'out'), { recursive: true });
const hotRoot = await fs.mkdtemp(path.join(root, 'out', 'plugin-hot-'));
const pluginDir = path.join(hotRoot, 'hot-demo');
const stableDir = path.join(hotRoot, 'stable');
const manifestFor = (name, version) => ({ name, version, permissions: ['clipboard:write'], tool_permissions: { ping: ['clipboard:write'] } });
const fixture = path.join(root, 'scripts', 'fixtures', 'darwin-only-plugin', 'index.js');
async function install(dir, name) {
  await fs.mkdir(dir);
  await fs.copyFile(fixture, path.join(dir, 'index.js'));
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(manifestFor(name, '0.1.0')));
}
async function until(predicate) {
  const deadline = Date.now() + 6000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待插件监听更新超时');
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}
let clipboardAllowed = false;
const hotHost = new PluginHost({
  pluginsDir: hotRoot,
  gate: (_plugin, scopes) => !clipboardAllowed && scopes.includes('clipboard:write') ? '权限未授予' : null,
});
let stop;
try {
  await install(stableDir, 'stable');
  await hotHost.init();
  const stableGeneration = hotHost.getByDir('stable').generation;
  stop = hotHost.watch();
  await install(pluginDir, 'hot-demo');
  await until(() => hotHost.getByDir('hot-demo')?.state === 'ready');
  const firstGeneration = hotHost.getByDir('hot-demo').generation;
  check('新增插件即时进入工具列表', hotHost.getTools().some(({ fullName }) => fullName === 'hot_demo__ping'));
  check('MCP 工具执行前检查独立 scope', !(await hotHost.callTool('hot_demo__ping', {})).ok);
  clipboardAllowed = true;
  check('已授权的 MCP 工具可运行', (await hotHost.callTool('hot_demo__ping', {})).ok);
  await fs.writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifestFor('hot-demo', '0.2.0')));
  await until(() => hotHost.getByDir('hot-demo')?.state === 'ready' && hotHost.getByDir('hot-demo').generation > firstGeneration);
  check('热重载保留无关插件进程', stableGeneration === hotHost.getByDir('stable').generation);
  await fs.rm(pluginDir, { recursive: true });
  await until(() => !hotHost.getByDir('hot-demo'));
  check('移除后工具不可调用', !(await hotHost.callTool('hot_demo__ping', {})).ok);
} finally {
  stop?.();
  await hotHost.shutdown();
  await fs.rm(hotRoot, { recursive: true, force: true });
}

console.log('\n== 9. doc-writer 主干：模板 / 素材白名单 / DOCX 导出 ==');
// 主 host 在前文已 shutdown，这里用独立活宿主
const docHost = new PluginHost({ pluginsDir: path.join(root, 'plugins'), log: { log() {}, warn() {}, error() {} } });
await docHost.init();
const tpl = await docHost.callTool('doc_writer__list_templates', {});
check('模板列表含 project-proposal', tpl.ok && /project-proposal/.test(tpl.text));
const gt = await docHost.callTool('doc_writer__get_template', { id: 'project-proposal' });
const tplObj = gt.ok ? JSON.parse(gt.text) : {};
check('workspace+14 模块完整端口', gt.ok && tplObj.modules?.length === 14, String(tplObj.modules?.length));
check('模块依赖保留（functional-req ← construction）', Boolean(tplObj.modules?.find((m) => m.id === 'functional-req')?.dependsOn?.includes('construction')));
check('必需素材角色保留', (tplObj.materialFolders || []).some((f) => f.name.includes('必需')));
const matDir = path.join(root, 'scripts', 'fixtures', 'doc-materials');
const lm = await docHost.callTool('doc_writer__list_materials', { folder: matDir });
check('素材列表', lm.ok && JSON.parse(lm.text).length >= 1, lm.text.slice(0, 60));
const first = JSON.parse(lm.text)[0];
const rm = await docHost.callTool('doc_writer__read_material', { path: first.path });
check('素材读取含事实数值', rm.ok && rm.text.includes('120'));
const ex = await docHost.callTool('doc_writer__export_docx', {
  markdown: '# 测试文档\n\n## 第一章\n\n正文**加粗**。\n\n- 条目一\n- 条目二',
  title: 'ztool-test-doc',
});
check('DOCX 导出', ex.ok, ex.text.slice(0, 80));
if (ex.ok) {
  const buf = await fs.readFile(ex.text.trim());
  check('DOCX zip 魔数 PK', buf[0] === 0x50 && buf[1] === 0x4b);
  await fs.rm(ex.text.trim(), { force: true });
}
await docHost.shutdown();

console.log('\n== 10. deepagents 执行层：BridgeChatModel 转换 + agent invoke（stub 模型，无 LLM）==');
const { BridgeChatModel } = await import('../plugins/doc-writer/bridge-model.js');
const { HumanMessage, ToolMessage, AIMessage } = await import('@langchain/core/messages');
let captured = null;
const fakeMcp = {
  server: {
    request: async (req) => {
      captured = req;
      return {
        message: {
          content: 'final',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_material', arguments: '{"path":"x"}' } }],
        },
      };
    },
  },
};
const bridge = new BridgeChatModel(fakeMcp);
const gen = await bridge._generate([
  new HumanMessage('hi'),
  new AIMessage({ content: '', tool_calls: [{ id: 'c0', name: 'grep_materials', args: { pattern: 'p' }, type: 'tool_call' }] }),
  new ToolMessage({ content: 'hit', tool_call_id: 'c0' }),
], { tools: [{ type: 'function', function: { name: 'read_material', description: 'd', parameters: { type: 'object', properties: {} } } }] });
check('请求 method 为 ztool/complete', captured?.method === 'ztool/complete');
check('消息角色转换 human/ai/tool', captured.params.messages.map((m) => m.role).join(',') === 'user,assistant,tool');
check('ai tool_calls 转 OpenAI 格式', captured.params.messages[1].tool_calls?.[0]?.function?.name === 'grep_materials');
check('tool_call_id 保留', captured.params.messages[2].tool_call_id === 'c0');
check('响应 tool_calls 解析回 AIMessage', gen.generations[0].message.tool_calls?.[0]?.name === 'read_material');
check('bindTools 存在（agent 节点要求）', typeof bridge.bindTools === 'function');

const { createDeepAgent } = await import('deepagents');
const { tool: lcTool } = await import('langchain');
const { z: zz } = await import('zod');
class StubModel extends BridgeChatModel {
  async _generate() {
    const { AIMessage: AM } = await import('@langchain/core/messages');
    return { generations: [{ text: 'ok', message: new AM('ok') }] };
  }
}
const stubAgent = createDeepAgent({
  model: new StubModel(fakeMcp),
  tools: [lcTool(async () => 'x', { name: 't', description: 't', schema: zz.object({}) })],
  systemPrompt: 'test',
});
const inv = await stubAgent.invoke({ messages: [{ role: 'user', content: 'hi' }] });
check('deepagents invoke 闭环', inv.messages[inv.messages.length - 1].content === 'ok');

console.log(failed ? '\n存在失败项 ✗' : '\n全部通过 ✓');
process.exit(failed ? 1 : 0);
