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
└── desktop-tidy/        整理桌面（按类型归档，支持 dryRun 预演）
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

## 插件自带 UI

插件除了工具，还可以带一个交互界面（参考 `plugins/wallpaper/ui/`）：

1. `plugin.json` 加 `"ui": "ui/index.html"`
2. 该 HTML 跑在独立 webview 里（与主窗口隔离），通过桥接 API 与主进程通信：

   ```js
   // 只能调用本插件自己的工具，主进程按 webview 的 URL 校验来源
   const res = await window.ztoolPlugin.callTool('list_images', { folder });
   window.ztoolPlugin.close(); // 回到主输入界面
   ```

3. JPG、PNG、BMP 本地缩略图可用 `ztool-file:///` 协议引用：

   ```js
   img.src = 'ztool-file:///' + path.split('\\').map(encodeURIComponent).join('/');
   ```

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
实机验证脚本：`scripts/demo-region.mjs`（模拟拖拽 + Enter + 剪贴板尺寸校验）。

## 已知限制 / TODO

- 仅 Windows（壁纸、桌面路径均为 Win32 语义）
- 未打包（`electron-builder` 未配置）
- 无插件市场、无插件权限模型（MVP 阶段插件 = 本地可信代码）
- 离线匹配只支持简单意图，正经用请配置 LLM
- 桌面整理会真实移动文件，首次使用建议先说「预演一下整理桌面」
