import { completionEndpoint } from './config.js';

const SYSTEM_PROMPT = `你是 ztool 桌面助手的执行代理，运行在用户的 Windows 电脑上。
用户会用自然语言下达指令。规则：
1. 如果用户意图与某个工具匹配，直接调用该工具；缺失的参数根据上下文合理推断（如图片路径、选项）。
2. 一次调用一个最匹配的工具即可，不要重复调用。
3. 如果与所有工具都无关，用一两句中文简短回答。
4. 绝不编造工具执行结果。`;

/**
 * 路由：自然语言 -> 工具调用。
 * - 配置了 LLM：走 OpenAI 兼容 /chat/completions，带 tools 做 function calling
 * - 未配置：离线关键词匹配（保证没 API key 也能跑通链路）
 */
export class Router {
  constructor({ host, getConfig }) {
    this.host = host;
    this.getConfig = getConfig;
  }

  async run(text, runId) {
    const tools = this.host.getTools();
    const config = this.getConfig();
    if (config.useLLM) return this.#runLLM(text, tools, config, runId);
    if (tools.length === 0) {
      return { ok: false, via: 'none', text: '没有已加载的插件工具，请检查 plugins/ 目录' };
    }
    return this.#runFallback(text, tools, runId);
  }

  async #runLLM(text, tools, config, runId) {
    const body = {
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
    };
    if (tools.length) body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.fullName,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));

    let message;
    try {
      message = await requestCompletion(config, body);
    } catch (err) {
      return { ok: false, via: 'llm', text: err.message };
    }

    const call = message.tool_calls?.[0];
    if (!call) {
      const text = typeof message.content === 'string' ? message.content : '';
      return { ok: true, via: 'llm', text: text || '（模型无输出）' };
    }

    let args;
    try {
      args = JSON.parse(call.function?.arguments || '{}');
      if (!call.function?.name || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error();
    } catch {
      return { ok: false, via: 'llm', text: '模型返回的工具参数格式有误。' };
    }
    const result = await this.host.callTool(call.function.name, args, { source: 'llm', runId });
    return { ...result, via: 'llm' };
  }

  /**
   * 离线兜底：2-gram 关键词打分选工具 + 正则抽参数。
   * 仅用于未配置 LLM 时验证链路，能力有限。
   */
  async #runFallback(text, tools, runId) {
    const best = matchTool(text, tools);
    if (!best) {
      const list = tools.map((t) => `- ${t.fullName}: ${t.description}`).join('\n');
      return {
        ok: false,
        via: 'fallback',
        text: `没有匹配到工具（未配置 LLM，仅支持关键词匹配）。当前可用工具：\n${list}`,
      };
    }
    const args = extractArgs(text, best.inputSchema);
    const res = await this.host.callTool(best.fullName, args, { source: 'fallback', runId });
    return { ...res, via: 'fallback' };
  }
}

export async function requestCompletion({ baseUrl, apiKey, model }, body, timeout = 60_000) {
  const endpoint = completionEndpoint(baseUrl);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model, ...body }),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new Error(err.name === 'TimeoutError' ? 'LLM 请求超时。' : '无法连接到 LLM 服务，请检查服务地址和网络。');
  }
  if (response.status === 401) {
    throw new Error(apiKey
      ? 'LLM 认证失败（HTTP 401）。请核对 API Key 是否有效，并与服务地址对应。'
      : 'LLM 服务要求认证（HTTP 401）。请在设置中填写该服务的 API Key。');
  }
  if (!response.ok) throw new Error(`LLM 服务返回 HTTP ${response.status}。`);
  const data = await response.json().catch(() => null);
  const message = data?.choices?.[0]?.message;
  if (!message) throw new Error('LLM 服务返回了无效的 Chat Completions 响应。');
  return message;
}

/** 导出用于测试：给输入文本和工具列表，返回最佳匹配（null = 无匹配） */
export function matchTool(text, tools) {
  let best = null;
  let bestScore = 0;
  for (const t of tools) {
    let score = 0;
    const corpus = `${t.fullName} ${t.description}`.toLowerCase();
    // 中文 2-gram 匹配（只切汉字：路径里的 ASCII 碎片如 "pi" 会误命中 "Pin"）
    const clean = text.toLowerCase();
    for (let i = 0; i < clean.length - 1; i++) {
      const gram = clean.slice(i, i + 2);
      if (!/^[一-鿿]{2}$/.test(gram)) continue;
      if (corpus.includes(gram)) score += 1;
    }
    // 工具名 token 匹配（wallpaper / tidy / desktop ...）
    for (const tok of t.fullName.toLowerCase().split(/[_\s]+/)) {
      if (tok.length >= 3 && clean.includes(tok)) score += 3;
    }
    if (score > bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return bestScore >= 1 ? best : null;
}

/** 从自然语言里粗暴抽参数：路径用正则，布尔默认 false，字符串留空 */
export function extractArgs(text, inputSchema) {
  const args = {};
  const props = inputSchema?.properties || {};
  const pathMatch =
    text.match(/[A-Za-z]:[\\/][^\s"'，。；！？、]+/) ||
    text.match(/"([^"]+)"/) ||
    text.match(/“([^”]+)”/);
  for (const [key, schema] of Object.entries(props)) {
    const type = schema.type;
    if (type === 'string' && /path|file|image|url/i.test(key) && pathMatch) {
      args[key] = pathMatch[1] ?? pathMatch[0];
    } else if (type === 'boolean') {
      args[key] = /dry\s*run|预演|预览|看看/i.test(text);
    } else if (type === 'string') {
      args[key] = pathMatch ? (pathMatch[1] ?? pathMatch[0]) : text;
    }
  }
  return args;
}
