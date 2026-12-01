const kinds = { command: '指令', plugin: '插件调用', system: '系统事件' };
const states = { running: '执行中', success: '成功', error: '失败', info: '信息', interrupted: '已中断' };
const sources = { llm: 'LLM', fallback: '离线匹配', 'plugin-ui': '插件界面', mcp: 'MCP' };
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });

export function initActivity() {
  const list = document.getElementById('activity-list');
  const filter = document.getElementById('activity-filter');
  const more = document.getElementById('activity-more');
  const filePath = document.getElementById('database-path');
  let request = 0;
  let next;

  async function load(append = false) {
    const current = ++request;
    list.setAttribute('aria-busy', 'true');
    more.disabled = true;
    if (!append) {
      next = undefined;
      more.hidden = true;
      list.replaceChildren(message('正在读取日志…'));
    }
    try {
      const { entries, file, error, hasMore } = await window.ztool.activity({ kind: filter.value, before: next });
      if (current !== request) return;
      filePath.textContent = file;
      if (!append) list.replaceChildren();
      if (error) list.append(message(error));
      if (!entries.length && !error && !append) list.append(message('暂无符合条件的记录。'));
      list.append(...entries.map(renderEntry));
      next = entries.at(-1)?.id;
      more.hidden = !hasMore;
    } catch {
      if (current !== request) return;
      if (!append) list.replaceChildren();
      list.append(message('暂时无法读取活动日志。'));
    } finally {
      if (current === request) {
        list.setAttribute('aria-busy', 'false');
        more.disabled = false;
      }
    }
  }
  filter.addEventListener('change', () => load());
  document.getElementById('refresh-activity').addEventListener('click', () => load());
  more.addEventListener('click', () => load(true));
  return { load };
}

function message(text) {
  const item = document.createElement('p');
  item.className = 'muted';
  item.textContent = text;
  return item;
}

function renderEntry(entry) {
  const expandable = Boolean(entry.detail || entry.title.length > 80);
  const item = document.createElement(expandable ? 'details' : 'div');
  item.className = 'activity-entry';
  item.dataset.status = entry.status;
  const row = document.createElement(expandable ? 'summary' : 'div');
  row.className = 'activity-row';
  const title = document.createElement('span');
  title.className = 'activity-title';
  title.textContent = entry.title;
  title.title = entry.title;
  const meta = document.createElement('span');
  meta.className = 'activity-meta';
  meta.textContent = [kinds[entry.kind], dateFormat.format(entry.createdAt), sources[entry.source],
    entry.durationMs === null ? '' : `${entry.durationMs} ms`].filter(Boolean).join(' · ');
  const status = document.createElement('span');
  status.className = 'activity-state';
  status.textContent = states[entry.status] || entry.status;
  row.append(title, meta, status);
  item.append(row);
  if (expandable) {
    const detail = document.createElement('pre');
    detail.textContent = [entry.title.length > 80 ? entry.title : '', entry.detail].filter(Boolean).join('\n\n');
    item.append(detail);
  }
  return item;
}
