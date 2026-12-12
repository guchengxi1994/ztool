# ztool

AI 驱动的本地执行助手：统一入口（全局热键 + 输入框）+ MCP 插件体系。
自然语言下达指令，LLM（或离线关键词匹配）路由到插件工具并**真正在本地执行**。

## 快速开始

需要 Windows 和 Node.js 22.12 或更新版本。

```bash
npm install          # workspaces 一次装齐 app + 所有插件依赖
npm start            # 启动，窗口默认隐藏，按热键唤出
npm run test:plugins # 插件链路测试（安全模式：不动真实桌面/壁纸）
```

- 默认热键 `Alt+Z`；被占用时自动回退 `Ctrl+Alt+Z` → `Alt+Q` → `Ctrl+Shift+Z`，
  实际生效的热键显示在窗口底栏和托盘菜单里
- 工作台失焦自动隐藏。`Esc` 从插件、日志或设置返回工作台，在工作台隐藏窗口
- 托盘图标：显示/隐藏、重新加载插件、退出

## 配置 LLM

在工作台右上角打开「设置」，填写 OpenAI 兼容服务的地址、模型名称和 API Key，可以先测试连接。保存后立即生效。

- 服务地址可以填写 API 根地址，也可以直接填写完整的 `/chat/completions` 地址。
- 「自动」模式在有 API Key 时使用 LLM，否则使用离线关键词匹配。
- 使用 Ollama 时，地址填 `http://localhost:11434/v1`，模型填本机已安装的名称，模式选「始终使用 LLM」。API Key 可以留空。
- 设置保存在 Electron 用户数据目录的 `settings.json` 中，通过设置页保存的 API Key 使用 Windows 加密。
- 配置优先级从高到低为环境变量、设置页、`config.json` 和默认值。支持 `ZTOOL_API_KEY` / `OPENAI_API_KEY`、`ZTOOL_BASE_URL`、`ZTOOL_MODEL`。现有 `config.json` 及自定义 `shortcut` 继续有效。

## 活动日志

「活动日志」可按指令、插件调用和系统事件筛选。指令文本、结果、状态及耗时记录在 Electron 用户数据目录的 `activity.sqlite`，实际路径显示在日志页底部。中途退出时，未完成的指令会在下次启动后标记为「已中断」。

## 架构

```
app/
├── src/main.js          Electron 主进程：热键、托盘、无边框窗口、IPC
├── src/preload.cjs      contextBridge 暴露 ztool API
├── src/lib/mcp-host.js  插件宿主：每个插件一个独立进程（MCP over stdio），崩溃隔离
├── src/lib/router.js    路由：自然语言 -> tool call（LLM function calling / 离线兜底）
├── src/lib/execution.js 指令执行入口，关联指令与插件调用日志
├── src/lib/activity.js  SQLite 活动存储与分页查询
├── src/lib/config.js    配置优先级与密钥持久化
└── renderer/            浅色工作台、插件、活动日志和 LLM 设置

plugins/
├── wallpaper/           改壁纸（Win32 SystemParametersInfoW，经 PowerShell 调用）
├── desktop-tidy/        整理桌面（按类型归档，支持 dryRun 预演）
└── power-schedule/      定时关机 / 定时休眠（shutdown /s /t + 一次性计划任务）
```

关键设计：

1. **插件 = MCP server**。每个插件是独立 node 进程，通过 stdio 收发 JSON-RPC。
   插件崩溃不影响主程序；打包后用 `ELECTRON_RUN_AS_NODE=1` 让 Electron 二进制当 node 跑插件。
2. **插件清单即 AI 工具声明**。`plugin.json` 的 displayName/description 会拼进
   工具的 description，LLM 靠它做意图匹配——给人看的元数据和给 AI 看的是同一份。
3. **每条指令独立执行**。路由器根据当前配置处理自然语言，执行入口维护指令状态并把插件调用与该指令关联。以后可在执行入口接入长程智能体 runtime。

## 写一个新插件

1. 新建 `plugins/<name>/`，写 `plugin.json`：

   ```json
   {
     "name": "schedule",
     "displayName": "日程",
     "description": "创建和查询本地日程提醒",
     "version": "0.1.0",
     "runtime": "node",
     "entry": "index.js"
   }
   ```

2. `index.js` 写一个标准 MCP server（照抄 `plugins/wallpaper/index.js` 的结构）：

   ```js
   import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
   import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
   import { z } from 'zod';

   const server = new McpServer({ name: 'schedule', version: '0.1.0' });
   server.tool('add_event', '添加一条日程', { title: z.string() }, async ({ title }) => ({
     content: [{ type: 'text', text: `已添加: ${title}` }],
   }));
   await server.connect(new StdioServerTransport());
   ```

3. 在插件目录 `npm install`（或在根目录跑一次 `npm install`，workspaces 会自动带上），
   重启 ztool 或托盘菜单「重新加载插件」。

因为走的是标准 MCP，理论上任何现成的 MCP server 都能接进来——后续计划支持在
`config.json` 里直接声明外部 MCP server 作为插件。

## 插件配置契约

插件在 `plugin.json` 声明 `config`，ztool 在「设置 → 插件配置」生成表单。纯 MCP 插件和带界面的插件都能使用。下面是文生图插件的一份配置示例。

```json
{
  "config": {
    "version": 1,
    "fields": [
      { "key": "baseUrl", "type": "url", "label": "服务地址", "required": true, "placeholder": "https://example.com/v1" },
      { "key": "apiKey", "type": "secret", "label": "API Key", "required": true },
      { "key": "model", "type": "text", "label": "模型", "required": true },
      { "key": "timeoutSeconds", "type": "integer", "label": "超时秒数", "min": 1, "max": 300, "default": 60 },
      { "key": "saveLocally", "type": "boolean", "label": "保存到本地", "default": false },
      {
        "key": "size", "type": "select", "label": "尺寸", "default": "1024x1024",
        "options": [{ "value": "1024x1024", "label": "正方形" }, { "value": "1536x1024", "label": "横图" }]
      }
    ]
  }
}
```

- `version` 是表单契约版本。每个字段使用唯一的 `key`，并提供 `type` 和 `label`。可用 `description` 增加字段说明。当前支持 `text`、`url`、`secret`、`number`、`integer`、`boolean` 和 `select`。URL 须为 HTTP 或 HTTPS，请将凭据放在独立的 `secret` 字段。布尔值默认 `false`。
- 插件进程从 `JSON.parse(process.env.ZTOOL_PLUGIN_CONFIG || '{}')` 读取配置对象。数值和布尔值保留原类型，空的可选项省略。插件界面需要调用服务时，可通过现有的 MCP 工具桥接由插件进程发起请求。
- 必填项缺失时，工作台显示「待配置」，插件进程和工具会在配置齐全后启用。保存后只重启对应插件，并沿用其已有权限决定。停用状态需要在插件权限中重新启用。
- 每个插件按 manifest 的 `name` 保存到用户数据目录的 `plugin-config/`。`secret` 通过 Electron `safeStorage` 加密，表单只显示密钥保存状态。留空保留密钥，勾选「清除已保存的密钥」可删除。字段的 `key` 和 `type` 保持一致时，已保存的值会在插件更新后继续使用。
- 内置壁纸插件的「缩略图数量上限」使用同一契约，可作为实际例子。

## 插件自带 UI

插件除了工具，还可以带一个交互界面（参考 `plugins/wallpaper/ui/`）：

1. `plugin.json` 加 `"ui": "ui/index.html"`
2. 该 HTML 跑在独立 webview 里（与主窗口隔离），通过桥接 API 与主进程通信：

   ```js
   // 只能调用本插件自己的工具，主进程按 webview 的 URL 校验来源
   const res = await window.ztoolPlugin.callTool('list_images', { folder });
   window.ztoolPlugin.close(); // 回到主输入界面
   ```

3. JPG、PNG、BMP 本地预览通过授权桥接读取：

   ~~~js
   const image = await window.ztoolPlugin.readImage(filePath);
   if (image.ok) {
     const url = URL.createObjectURL(new Blob([image.data], { type: image.mime }));
     img.onload = img.onerror = () => URL.revokeObjectURL(url);
     img.src = url;
   }
   ~~~

插件显示在工作台输入框下方。带 UI 的插件可以点击卡片或输入插件名后回车打开。纯 MCP 插件的卡片展示插件和工具说明，工具仍可通过工作台指令调用。
开发时可设置 `ZTOOL_OPEN_PLUGIN` 为插件目录名，再运行 `npm start` 直达插件界面。
设计稿见 `design/` 目录。

## 插件平台能力（派生快捷键 / 原生窗口）

**派生快捷键**：`plugin.json` 声明，主进程注册全局热键：

```json
"shortcuts": [
  {
    "accelerator": "Alt+A",
    "fallbacks": ["Ctrl+Alt+A"],
    "action": { "window": "overlay.html", "mode": "overlay" }
  }
]
```

`action` 三种：`{window, mode}` 打开插件原生窗口；`{tool, args}` 直接执行插件工具；
`{ui: true}` 唤出 launcher 并打开插件 UI。主键被占用时按 `fallbacks` 顺序回退。

**原生窗口**：`ztoolPlugin.openWindow(url, mode)`，`overlay` = 全屏透明置顶遮罩，
`pin` = 小置顶窗。窗口加载插件自己的 HTML，来源校验同内嵌 UI。
工具结果也可用 MCP 标准字段 `structuredContent: { ztool: { openWindow: {...} } }`
下发开窗口指令（自然语言路由路径由此拉起遮罩）。

**平台桥接 API**（内嵌 UI 与原生窗口通用）：

| API | 作用 |
|---|---|
| `captureScreen()` | Electron desktopCapturer 截屏，按显示器分块返回 `{bounds, dataURL}` |
| `listWindows()` | 可见顶层窗口矩形（供"单击选窗口"） |
| `clipboardImage(dataURL)` | 写图片到系统剪贴板（Electron 45+ 为 W3C 异步 API） |
| `saveImage(dataURL)` | 弹保存对话框写 PNG |
| `closeWindow()` | 关闭当前原生窗口 |

参考实现：`plugins/screenshot/overlay.html` —— 微信级截屏编辑器
（框选/选窗口/尺寸标签 + 矩形/椭圆/箭头/画笔/马赛克/文字 + 调色 + 撤销 +
Enter 复制 / 双击复制 / 保存 / Esc 取消）。
**默认自动复制**：选区确认即写入剪贴板（可直接粘贴），标注落笔/撤销/文字提交后
同步刷新；工具栏 📋 开关（默认开，localStorage 记忆），关闭后回到 Enter/双击手动复制。
实机验证脚本：`scripts/demo-region.mjs`（模拟拖拽 + Enter 前/后剪贴板尺寸校验）。

## 插件权限与热插拔

在「设置 → 插件权限」点击「打开插件目录」。将带有 `plugin.json` 的插件文件夹放入 `plugins/`，应用会自动发现。修改插件文件会重载对应插件，移出目录会卸载其 MCP 进程、工具、快捷键及窗口。托盘保留「重新加载插件」，可在安装依赖或修正加载错误后手动重试。

### Phase 1：披露、首次使用授权和审计

- 首次发现插件时展示 manifest 声明。点击允许后启动插件，首次调用敏感工具或平台能力时再授权。
- `permissions` 声明插件可申请的能力。可用 `tool_permissions` 指定每个 MCP 工具所需的权限，未列出的工具使用插件的全部声明。`window_permissions` 可为指定原生窗口补充权限。
- 可在设置逐项授权或撤销，也可停用插件并撤销全部权限。插件版本、权限声明或工具和窗口的权限映射变化后需要重新披露。授权保存于用户数据目录的 `permissions.json`，授权决定、拒绝的调用和加载事件可在活动日志查看。
- 截图插件的全屏工具、框选窗口、剪贴板和保存入口分别检查权限。保存对话框只授权本次写入所选文件。

### Phase 2：目录范围与文件访问

- 路径型权限例如 `fs:read:~/Pictures`、`fs:write:~/.ztool/screenshots`。检查时展开主目录并解析真实路径，也校验新文件的父目录。桌面和图片语义权限包含 OneDrive 候选目录。
- 声明并获得 `fs:pick:read` 或 `fs:pick:write` 后可调用 `ztoolPlugin.requestFolder(mode)`。只有用户实际选择的目录进入授权记录。撤销选择权限也会撤销由它授予的目录。
- MCP 进程的常用 Node 文件操作由 `fs-guard.cjs` 检查，插件界面的本地图片走 `readImage(path)`。插件进程的依赖和自身目录具备只读访问。

### Phase 3：系统级隔离

当前文件检查面向本地可信插件。恶意插件可以通过子进程或原生代码绕过进程内检查。迁移 macOS 时，在现有 manifest、授权存储和 broker 下接 OS 沙箱 helper、TCC 与系统文件选择授权。

## 平台支持声明（support_platforms）

`plugin.json`：`"support_platforms": ["win32", "darwin"]`（Node `process.platform`
取值；省略 = 全平台）。未实现当前平台的插件**可见但不可用**：

- 工作台卡片半透明 + 「当前平台不可用」徽章，点击给出提示而非打开
- 工具不进路由（LLM/离线匹配都看不到），`callTool` 直接拒绝
- 不注册派生快捷键、不弹权限申请、原生窗口/平台桥接拒绝
- 迁移 macOS 时：把对应平台加进声明并实现平台层即可，UI 与策略层不用动

示例夹具：`scripts/fixtures/darwin-only-plugin/`（仅 darwin，测试用）。

## 电源计划插件（定时关机 / 定时休眠）

`plugins/power-schedule/`（仅 Windows，权限 `system:power`）。时间随口说，插件负责换算：

| 说法 | 换算 |
|---|---|
| “两小时后”“90分钟”“1.5小时”“一个半小时”“一刻钟”“2h 30m” | 时长 → 秒数 |
| “22:00”“22:30:15”“晚上10点半”“八点一刻”“凌晨1点” | 时刻；今天已过则顺延到明天 |
| “明天早上8点”“明晚10点”“后天”“12月25日 8点”“2026-12-25 08:00” | 带日期的时刻 |
| 没说时间 | 关机默认 60 秒倒计时（`/t 0` 无法撤销）；休眠会要求补充时间 |

- **定时关机** `schedule_shutdown`：系统自带的 `shutdown /s /t <秒数>`。Windows 弹倒计时提示，
  ztool 退出后照样生效；到点会**强制关闭程序**，请提前保存。重复设置会替换旧倒计时。
- **定时休眠** `schedule_hibernate`：`shutdown.exe` 的 `/h` 不能和 `/t` 组合，所以落成一次性
  系统计划任务（`ztool_hibernate_*`）到点执行 `shutdown /h`，ztool 退出后仍生效；休眠未启用时
  直接报错（`powercfg /h on` 开启），不会等到到点才静默失败。错过的任务不会补执行。
- **取消** `cancel_schedules`：`shutdown /a` 撤销关机倒计时 + 删除休眠计划任务，可只取消一类。
- **查看** `list_schedules`：休眠任务读自任务计划程序；关机倒计时 Windows 没有查询接口，
  只能显示本次运行中由 ztool 设置的那一个（要撤销直接“取消关机”即可，不需要先查）。

测试默认只预演（`dryRun`）不碰系统；真实往返会弹一次系统关机提示，需要显式开启：
`ZTOOL_TEST_POWER_LIVE=1 npm run test:plugins`。

## 已知限制 / TODO

- 仅 Windows（壁纸、桌面路径均为 Win32 语义）
- 未打包（`electron-builder` 未配置）
- 无插件市场，插件按本地可信代码运行
- 离线匹配只支持简单意图，正经用请配置 LLM
- 桌面整理会真实移动文件，首次使用建议先说「预演一下整理桌面」

## 文档生成插件（document-agents 迁移）

`plugins/doc-writer/` 端口自 `third_party/document-agents-main/`，按"只留主干"原则迁移：

**保留的主干设计**
- 模板**原样端口**（非拍平）：`templates/project-proposal/workspace-template.yaml`
  + `modules/*.yaml`（14 个模块，各含 depends_on / prompt.base / prompt.append /
  skills / context.materials）+ `skills/*/skill-manifest.yaml`（9 个）。
  resolver 照原 `prompt_resolver.py` 语义：additive 层 system → skill(base) →
  skills → module.append；内置 skill 无 body 时回退 description；
  模块 `depends_on` 的上游产物在起草时注入上下文，UI 并发调度尊重依赖序
- Harness 白名单素材工具：模型只能经 `list_materials` / `read_material` 接触素材，
  引用以 [n] 标注并汇总引用清单
- 大纲确认 interrupt → 逐章生成（tool-calling 循环读素材）→ reviewer 一致性检查 → 导出
- DOCX 导出（`docx` 库，markdown 主干语法：标题/段落/列表/加粗）

**砍掉的中间件**：PostgreSQL、MinIO/OpenDAL、MinerU、unoserver、sandbox、React web、
FastAPI——素材直读本地授权目录（fs-guard + JIT 文件夹授权），LLM 走平台桥接
`ztoolPlugin.complete()`（新增 `llm:complete` scope，密钥留主进程），UI 为插件自带页面。

**入口**：工作台卡片 / 输入"文档生成" / NL"生成一份…建议书"（`doc_generate` 工具经
structuredContent 指令开工作台并预填主题）。导出落 `~/Documents/ztool-docs`（声明 scope）。
素材支持 txt/md/docx（mammoth 提取）；PDF 解析未迁移（原依赖 MinerU）。

**导航结构**：工作台只保留输入与结果，高度自适应内容（无结果时上下 padding 对称）；
插件独立成「插件」导航模块——左键卡片进入插件，**右键开独立设置窗口**
（该插件的权限逐项开关 + 运行配置，原设置页两节已迁入；单例窗口，Esc/× 关闭）。

**冒烟截屏只截窗口**：`scripts/smoke-shot.mjs` 编排启动 app，由主进程
`capturePage` 自截本窗口像素（PrintWindow 对透明窗口有黑块缺陷，弃用），
不截桌面、不模拟按键；`ZTOOL_VIEW=plugins` / `ZTOOL_SETTINGS=<name>` 深链切视图。

**插件 UI 独立于 app**：webview 隔离进程，插件可用任意 UI 库。doc-writer 用
React + Ant Design（`ui-src/`），esbuild 打包到 `ui/dist/`（离线自包含，改 UI 后跑
`npm run build --workspace ztool-plugin-doc-writer`）。

**执行层 = deepagents（JS）**：宏观线性（大纲→逐章→审查）但**每步是真 agent**——
`draft_outline` / `draft_chapter` / `review_doc` 各跑一个 `createDeepAgent`，步内
tool-use（素材 read/grep/list 白名单）、上下文 summarization 由 harness 负责；
章节级 3 路并发在 UI 编排层。模型经 MCP 扩展请求 `ztool/complete`（server→client）
回主进程补全：`BridgeChatModel`（`bridge-model.js`）适配 LangChain BaseChatModel，
密钥不出主进程、`llm:complete` scope 照查。大纲 interrupt 与导出留在 UI。

版本坑（已适配，升级时注意）：deepagents 1.17 移除了 0.7 文档里的
`todoListMiddleware`（用默认 middleware 栈）；@langchain/core 1.5 移除
`Runnable.bind`，`bindTools` 需自实现（返回携带 tools 的新实例）。
