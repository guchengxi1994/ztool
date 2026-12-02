import { z } from 'zod';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { toJsonSchema } from '@langchain/core/utils/json_schema';

const CompleteResult = z.object({ message: z.any() });

/**
 * LangChain BaseChatModel 适配器：把 agent 的补全请求经 MCP 扩展
 * `ztool/complete` 发回 ztool 主进程（密钥不出主进程，llm:complete scope 照查）。
 */
export class BridgeChatModel extends BaseChatModel {
  constructor(mcp) {
    super({});
    this.mcp = mcp;
  }

  _llmType() { return 'ztool-bridge'; }

  // langchain agent 节点要求模型自带 bindTools；core 1.5 已移除 Runnable.bind，
  // 故返回携带 tools 的新实例（_generate 优先用 options.tools，回落到 boundTools）
  bindTools(tools, kwargs = {}) {
    const formatted = (tools || []).map((t) => (t.type === 'function' ? t : {
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.schema ? toJsonSchema(t.schema) : { type: 'object', properties: {} },
      },
    }));
    const clone = new this.constructor(this.mcp);
    clone.boundTools = formatted;
    clone.boundKwargs = kwargs;
    return clone;
  }

  async _generate(messages, options) {
    const payload = {
      messages: messages.map((m) => {
        const type = m.getType();
        const role = type === 'ai' ? 'assistant' : type === 'human' ? 'user' : type;
        const content = typeof m.content === 'string'
          ? m.content
          : (m.content || []).map((c) => c.text || '').join('');
        const out = { role, content };
        if (type === 'ai' && m.tool_calls?.length) {
          out.tool_calls = m.tool_calls.map((tc) => ({
            id: tc.id, type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
          }));
        }
        if (type === 'tool') out.tool_call_id = m.tool_call_id;
        return out;
      }),
      temperature: 0.3,
    };
    const tools = options?.tools?.length ? options.tools : this.boundTools;
    if (tools?.length) {
      payload.tools = tools.map((t) => (t.function ? t : {
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.schema ?? { type: 'object', properties: {} } },
      }));
    }
    const res = await this.mcp.server.request({ method: 'ztool/complete', params: payload }, CompleteResult);
    const msg = res.message || {};
    const ai = new AIMessage({
      content: msg.content || '',
      tool_calls: (msg.tool_calls || []).map((tc) => ({
        id: tc.id, name: tc.function?.name, args: JSON.parse(tc.function?.arguments || '{}'), type: 'tool_call',
      })),
    });
    return { generations: [{ text: msg.content || '', message: ai }] };
  }
}
