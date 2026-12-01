const modes = { auto: null, llm: true, offline: false };
const fieldNames = { baseUrl: '服务地址', apiKey: 'API Key', model: '模型名称' };

export function initSettings(onSaved) {
  const get = (id) => document.getElementById(id);
  const form = get('settings-form');
  const mode = get('execution-mode');
  const baseUrl = get('base-url');
  const model = get('model');
  const key = get('api-key');
  const clear = get('clear-key');
  const test = get('test-settings');
  const save = form.querySelector('[type="submit"]');
  const fields = { baseUrl, apiKey: key, model };
  let locked = new Set();
  let hasKey = false;
  let pending = false;
  let loaded = false;

  function feedback(text = '', status = '') {
    const element = get('settings-feedback');
    element.textContent = text;
    element.dataset.status = status;
  }

  function sync() {
    mode.disabled = pending || !loaded;
    clear.disabled = pending || !loaded;
    for (const [name, field] of Object.entries(fields)) {
      field.disabled = pending || !loaded || locked.has(name) || (name === 'apiKey' && clear.checked);
    }
    test.disabled = pending || !loaded;
    save.disabled = pending || !loaded;
    get('clear-key-row').hidden = !hasKey || locked.has('apiKey');
  }

  function show(settings) {
    locked = new Set(settings.overrides);
    hasKey = settings.hasKey;
    mode.value = Object.keys(modes).find((value) => modes[value] === settings.mode) ?? 'auto';
    baseUrl.value = settings.baseUrl;
    model.value = settings.model;
    key.value = '';
    clear.checked = false;
    key.placeholder = locked.has('apiKey') ? '来自环境变量' : hasKey ? '已有密钥，留空保留' : '本地模型可留空';
    get('key-help').textContent = '通过此页面保存的密钥使用 Windows 加密。';
    const notice = get('settings-overrides');
    notice.hidden = !locked.size;
    notice.textContent = `${[...locked].map((name) => fieldNames[name]).join('、')}由环境变量覆盖。`;
    loaded = true;
  }

  async function load() {
    if (pending) return;
    pending = true;
    sync();
    feedback();
    try {
      show(await window.ztool.getSettings());
    } catch {
      feedback('暂时无法读取设置。', 'error');
    } finally {
      pending = false;
      sync();
    }
  }

  async function apply(action) {
    if (pending || !loaded || !form.reportValidity()) return;
    const values = { mode: modes[mode.value], baseUrl: baseUrl.value, model: model.value, apiKey: key.value, clearKey: clear.checked };
    pending = true;
    sync();
    feedback(action === 'test' ? '正在连接…' : '正在保存…');
    try {
      if (action === 'test') {
        const result = await window.ztool.testSettings(values);
        feedback(result.text, result.ok ? 'success' : 'error');
      } else {
        const result = await window.ztool.saveSettings(values);
        if (result.ok) {
          show(result.settings);
          feedback('设置已保存并生效。', 'success');
          onSaved();
        } else {
          feedback(result.text, 'error');
        }
      }
    } catch {
      feedback('操作失败，请重试。', 'error');
    } finally {
      pending = false;
      sync();
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    apply('save');
  });
  test.addEventListener('click', () => apply('test'));
  clear.addEventListener('change', sync);
  return { load };
}
