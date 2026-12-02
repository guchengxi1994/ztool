import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Document, Packer, Paragraph, TextRun, HeadingLevel } from 'docx';
import mammoth from 'mammoth';
import { parse as parseYaml } from 'yaml';
// 重依赖懒加载：deepagents/langchain 冷启动慢，不能拖垮插件连接握手
let heavyPromise = null;
const loadHeavy = () => (heavyPromise ??= Promise.all([
  import('deepagents'),
  import('langchain'),
  import('./bridge-model.js'),
]).then(([da, lc, bm]) => ({ createDeepAgent: da.createDeepAgent, tool: lc.tool, BridgeChatModel: bm.BridgeChatModel })));

// 主干端口自 third_party/document-agents-main：
// 保留 Prompt 分层 / Harness 白名单素材工具 / 引用 / reviewer / DOCX 导出；
// 砍掉 PostgreSQL / MinIO / MinerU / unoserver / sandbox（素材直读本地授权目录）。
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const TPL_DIR = path.join(HERE, 'templates');
const OUT_DIR = path.join(os.homedir(), 'Documents', 'ztool-docs');
const MATERIAL_EXT = new Set(['.txt', '.md', '.docx']);

const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (err) => ({ content: [{ type: 'text', text: `失败: ${err.message}` }], isError: true });

async function listMaterials(folder) {
  const dir = path.resolve(folder);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    if (!e.isFile() || !MATERIAL_EXT.has(path.extname(e.name).toLowerCase())) continue;
    files.push({ path: path.join(dir, e.name), name: e.name, kind: path.extname(e.name).slice(1) });
  }
  return JSON.stringify(files);
}

async function readMaterial(p) {
  const abs = path.resolve(p);
  const ext = path.extname(abs).toLowerCase();
  if (ext === '.docx') {
    const r = await mammoth.extractRawText({ path: abs });
    return r.value.slice(0, 200_000);
  }
  const text = await fs.readFile(abs, 'utf8');
  return text.slice(0, 200_000);
}

/** 极简 markdown -> docx：标题/段落/列表/引用/加粗（主干够用） */
function mdToParagraphs(md) {
  const out = [];
  const inline = (text) => {
    const runs = [];
    const parts = String(text).split(/(\*\*[^*]+\*\*)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('**') && part.endsWith('**')) {
        runs.push(new TextRun({ text: part.slice(2, -2), bold: true }));
      } else {
        runs.push(new TextRun(part));
      }
    }
    return runs;
  };
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      const level = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3][h[1].length - 1];
      out.push(new Paragraph({ text: h[2], heading: level }));
    } else if (/^[-*]\s+/.test(line)) {
      out.push(new Paragraph({ children: inline(line.replace(/^[-*]\s+/, '')), bullet: { level: 0 } }));
    } else if (/^\d+[.、]\s+/.test(line)) {
      out.push(new Paragraph({ children: inline(line.replace(/^\d+[.、]\s+/, '')), numbering: undefined, indent: { left: 360 } }));
    } else if (/^>\s?/.test(line)) {
      out.push(new Paragraph({ children: inline(line.replace(/^>\s?/, '')), indent: { left: 360 } }));
    } else if (/^\|/.test(line)) {
      out.push(new Paragraph({ children: inline(line.replace(/\|/g, ' ').trim()) }));
    } else {
      out.push(new Paragraph({ children: inline(line) }));
    }
  }
  return out;
}

async function exportDocx({ markdown, title, fileName }) {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const safe = String(fileName || title || 'document').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
  const out = path.join(OUT_DIR, `${safe}.docx`);
  const doc = new Document({
    title,
    sections: [{
      children: [
        new Paragraph({ text: title, heading: HeadingLevel.TITLE }),
        ...mdToParagraphs(markdown),
      ],
    }],
  });
  await fs.writeFile(out, await Packer.toBuffer(doc));
  return out;
}

const server = new McpServer({ name: 'doc-writer', version: '0.1.0' });

server.tool('list_templates', '列出可用文档模板（workspace + modules 两层 YAML，原样端口自 document-agents）', {}, async () => {
  try {
    const dirs = await fs.readdir(TPL_DIR, { withFileTypes: true });
    const list = [];
    for (const d of dirs.filter((x) => x.isDirectory())) {
      const ws = await loadWorkspace(d.name).catch(() => null);
      if (ws) list.push({
        id: ws.id, name: ws.name, description: ws.description,
        sections: ws.moduleDocs.length, materialFolders: ws.material_folders || [],
      });
    }
    return ok(JSON.stringify(list));
  } catch (err) { return fail(err); }
});

server.tool('get_template', '读取模板结构：workspace system、模块顺序/依赖/素材角色（章节 prompt 在服务端解析）', { id: z.string() }, async ({ id }) => {
  try {
    const ws = await loadWorkspace(id);
    return ok(JSON.stringify({
      id: ws.id, name: ws.name, description: ws.description, version: ws.version,
      exportFormat: ws.export_format, materialFolders: ws.material_folders || [],
      system: ws.prompt?.system || '',
      modules: ws.moduleDocs.map((m) => ({
        id: m.id, name: m.name, dependsOn: m.depends_on || [], contextMaterials: m.context?.materials || [],
      })),
    }));
  } catch (err) { return fail(err); }
});

server.tool(
  'list_materials',
  '列出授权素材文件夹中的 txt/md/docx 文件（Harness 白名单工具）',
  { folder: z.string().describe('素材文件夹路径') },
  async ({ folder }) => {
    try { return ok(await listMaterials(folder)); } catch (err) { return fail(err); }
  }
);

server.tool(
  'read_material',
  '读取单个素材全文（Harness 白名单工具，模型只能经此读素材）',
  { path: z.string().describe('素材文件路径') },
  async ({ path: p }) => {
    try { return ok(await readMaterial(p)); } catch (err) { return fail(err); }
  }
);

server.tool(
  'export_docx',
  '把 markdown 正文导出为 DOCX，保存到 ~/Documents/ztool-docs',
  {
    markdown: z.string().describe('完整 markdown 正文'),
    title: z.string().describe('文档标题'),
    fileName: z.string().optional().describe('文件名（不含扩展名）'),
  },
  async (args) => {
    try { return ok(await exportDocx(args)); } catch (err) { return fail(err); }
  }
);

server.tool(
  'doc_generate',
  '生成文档：打开文档工作台（主题预填），走大纲确认→分段生成→reviewer→导出主干',
  { topic: z.string().optional().describe('文档主题') },
  async ({ topic }) => ({
    content: [{ type: 'text', text: '已打开文档工作台' }],
    structuredContent: {
      ztool: { openWindow: { url: `ui/index.html?topic=${encodeURIComponent(topic || '')}`, mode: 'overlay' } },
    },
  })
);

// ---- 执行层：deepagents（JS）。每步是一个真 agent：步内规划、素材工具、
// ---- 上下文 summarization 由 harness 负责；模型经 MCP ztool/complete 回主进程。

/** 素材白名单 tools（Harness 思想）+ grep 检索；refs 记录引用 */
async function makeAgent(mcp, systemPrompt, refs, folder) {
  const { createDeepAgent, tool, BridgeChatModel } = await loadHeavy();
  const listTool = tool(
    async () => listMaterials(folder).catch(() => '[]'),
    { name: 'list_materials', description: '列出授权素材文件夹中的可用素材', schema: z.object({}) }
  );
  const readTool = tool(
    async ({ path: p }) => {
      const t = await readMaterial(p);
      if (!refs.includes(p)) refs.push(p);
      return t;
    },
    { name: 'read_material', description: '读取单个素材全文（受控白名单）。引用其中事实时用 [n] 标注编号。', schema: z.object({ path: z.string() }) }
  );
  const grepTool = tool(
    async ({ pattern }) => {
      let re;
      try { re = new RegExp(pattern, 'i'); } catch { return '无效正则'; }
      const files = JSON.parse(await listMaterials(folder).catch(() => '[]'));
      const hits = [];
      for (const f of files) {
        const text = await readMaterial(f.path).catch(() => '');
        text.split(/\r?\n/).forEach((line, i) => {
          if (hits.length < 40 && re.test(line)) hits.push(`${f.name}:${i + 1}: ${line.trim()}`);
        });
      }
      return hits.join('\n') || '(无命中)';
    },
    { name: 'grep_materials', description: '按正则检索全部素材，返回 文件:行号: 命中行（最多40条）', schema: z.object({ pattern: z.string() }) }
  );
  // 默认 middleware 栈（summarization/filesystem 为 1.17 必需脚手架）；
  // planning 入口跨版本变动（0.7 的 todoListMiddleware 在 1.17 已移除），不赌私有 API
  return createDeepAgent({
    model: new BridgeChatModel(mcp),
    tools: [listTool, readTool, grepTool],
    systemPrompt,
  });
}

async function runAgent(agent, user) {
  const res = await agent.invoke({ messages: [{ role: 'user', content: user }] });
  const last = res.messages[res.messages.length - 1];
  return typeof last.content === 'string' ? last.content : (last.content || []).map((c) => c.text || '').join('');
}

// ---- 模板层：原样端口 document-agents 的 workspace + modules YAML ----
const SKILLS_DIR = path.join(HERE, 'skills');

async function loadWorkspace(id) {
  const dir = path.join(TPL_DIR, String(id).replace(/[^\w-]/g, ''));
  const ws = parseYaml(await fs.readFile(path.join(dir, 'workspace-template.yaml'), 'utf8'));
  ws.moduleDocs = [];
  for (const mid of ws.modules || []) {
    ws.moduleDocs.push(parseYaml(await fs.readFile(path.join(dir, 'modules', `${mid}.yaml`), 'utf8')));
  }
  return ws;
}

// 原 prompt_resolver 语义：base/skills 是 additive 层；内置 skill 仅 manifest，
// 无 body 时回退为 description（_skill_layer 的 fallback）
async function skillLayer(id) {
  try {
    const spec = parseYaml(await fs.readFile(path.join(SKILLS_DIR, String(id).replace(/[^\w-]/g, ''), 'skill-manifest.yaml'), 'utf8'));
    return `可用能力：${id} —— ${spec.description || ''}`;
  } catch {
    return '';
  }
}

async function resolveChapterSystem(ws, mod) {
  const layers = [ws.prompt?.system || ''];
  if (mod.prompt?.base) layers.push(await skillLayer(mod.prompt.base));
  for (const s of mod.skills || []) layers.push(await skillLayer(s));
  if (mod.prompt?.append) layers.push(mod.prompt.append);
  return layers.filter(Boolean).join('\n\n');
}

server.tool(
  'draft_outline',
  'agent 产出章节大纲（deepagents 步内规划；章节序来自 workspace.modules）',
  { topic: z.string(), templateId: z.string(), folder: z.string().optional() },
  async ({ topic, templateId, folder }) => {
    try {
      const ws = await loadWorkspace(templateId);
      const refs = [];
      const agent = await makeAgent(server, (ws.prompt?.system || '') + '\n当前阶段：只输出章节大纲（## 章节标题行），不要正文。', refs, folder || '');
      const list = folder ? await listMaterials(folder).catch(() => '[]') : '[]';
      const names = JSON.parse(list).map((m, i) => `[${i + 1}] ${m.name}`).join('\n') || '（无素材）';
      return ok(await runAgent(agent, `主题：${topic}\n模板模块序：${ws.moduleDocs.map((m) => m.name).join('、')}\n素材清单：\n${names}\n先产出章节大纲（仅 ## 章节标题列表）。`));
    } catch (err) { return fail(err); }
  }
);

server.tool(
  'draft_chapter',
  'agent 起草单章：workspace system + skill 层 + 模块详细 prompt.append + 上游产物注入 + 素材 read/grep + 引用 [n]',
  {
    topic: z.string(), templateId: z.string(), folder: z.string().optional(),
    outline: z.string(), title: z.string(),
    upstream: z.record(z.string()).optional().describe('上游模块 id -> 已生成正文（depends_on 注入）'),
  },
  async ({ topic, templateId, folder, outline, title, upstream }) => {
    try {
      const ws = await loadWorkspace(templateId);
      const mod = ws.moduleDocs.find((m) => m.name === title || m.id === title);
      if (!mod) throw new Error(`模板中无此模块: ${title}`);
      const refs = [];
      const system = await resolveChapterSystem(ws, mod)
        + `\n当前章节：${mod.name}\n只输出本章节正文（## ${mod.name} 开头），引用素材事实用 [n]。`;
      const agent = await makeAgent(server, system, refs, folder || '');
      const list = folder ? await listMaterials(folder).catch(() => '[]') : '[]';
      const names = JSON.parse(list).map((m, i) => `[${i + 1}] ${m.name}`).join('\n') || '（无素材：通用知识推演，数据标注实施阶段确定）';
      const up = Object.entries(upstream || {}).filter(([, v]) => v);
      const upBlock = up.length
        ? '\n\n上游产物（直接依据撰写，不要重复整段转述）：\n' + up.map(([k, v]) => `### ${k}\n${v}`).join('\n\n')
        : '';
      const content = await runAgent(agent, `主题：${topic}\n确认大纲：\n${outline}\n素材清单（编号）：\n${names}${upBlock}`);
      return { content: [{ type: 'text', text: content }], structuredContent: { refs } };
    } catch (err) { return fail(err); }
  }
);

server.tool(
  'review_doc',
  'reviewer agent 一致性检查：事实支撑/引用编号/大纲覆盖/输出纪律',
  { markdown: z.string(), folder: z.string().optional() },
  async ({ markdown, folder }) => {
    try {
      const refs = [];
      const agent = await makeAgent(
        server,
        '你是文档一致性审查员。可用素材工具核实。检查：1) 事实与数值是否有素材支撑或标注"实施阶段确定"；2) 引用编号 [n] 是否都在素材清单内；3) 章节是否覆盖大纲；4) 是否违反输出纪律（元说明/防御性表述）。输出问题列表；无问题输出"通过"。',
        refs, folder || ''
      );
      const list = folder ? await listMaterials(folder).catch(() => '[]') : '[]';
      const names = JSON.parse(list).map((m, i) => `[${i + 1}] ${m.name}`).join('\n') || '（无素材）';
      return ok(await runAgent(agent, `素材清单：\n${names}\n\n待审文档：\n${markdown}`));
    } catch (err) { return fail(err); }
  }
);

await server.connect(new StdioServerTransport());
