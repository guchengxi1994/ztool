export function initPluginConfig() {
  const get = (id) => document.getElementById(id);
  const section = get('plugin-config-section');
  const select = get('plugin-config-select');
  const form = get('plugin-config-form');
  const fields = get('plugin-config-fields');
  const submit = form.querySelector('[type="submit"]');
  const status = get('plugin-config-feedback');
  let choices = [];
  let loaded;
  let readers = [];
  let request = 0;
  let saving = false;

  function feedback(text = '', state = '') {
    status.textContent = text;
    status.dataset.status = state;
  }

  async function refresh(plugins, preferred) {
    choices = plugins.filter((plugin) => plugin.configurable);
    const previous = preferred || select.value;
    select.replaceChildren(...choices.map((plugin) => new Option(plugin.displayName, plugin.name)));
    // 指定插件无配置声明时整节隐藏（单插件设置窗口语义）
    section.hidden = !choices.length || Boolean(preferred && !choices.some((p) => p.name === preferred));
    if (choices.some((plugin) => plugin.name === previous)) select.value = previous;
    // 指定 preferred 时不回退到别的插件：无配置声明的插件应显示空，而不是串到第一个可配置插件
    const plugin = preferred
      ? choices.find((p) => p.name === preferred)
      : choices.find(({ name }) => name === select.value);
    if (plugin) select.value = plugin.name;
    if (!saving && (preferred || plugin?.generation !== loaded?.generation)) await load(plugin);
    if (preferred && plugin) {
      section.scrollIntoView({ block: 'start' });
      select.focus({ preventScroll: true });
    }
  }

  async function load(plugin, message, state) {
    const current = ++request;
    loaded = null;
    readers = [];
    fields.replaceChildren();
    form.hidden = !plugin;
    if (!plugin) return;
    submit.disabled = true;
    feedback('正在读取插件配置…');
    try {
      const data = await window.ztool.pluginConfig({ name: plugin.name, generation: plugin.generation });
      if (current !== request) return;
      if (!data.ok) {
        feedback(data.text, 'error');
        return;
      }
      readers = data.fields.map((field) => renderField(field, fields));
      loaded = plugin;
      submit.disabled = false;
      if (message) feedback(message, state);
      else if (data.invalid.length) feedback('请更新标记的配置项。', 'error');
      else if (data.tooLarge) feedback('配置超过大小限制，请缩短输入。', 'error');
      else if (data.missing.length) feedback('请填写必填项以启动插件。');
      else feedback();
    } catch {
      if (current === request) feedback('无法读取插件配置。', 'error');
    }
  }

  select.onchange = () => load(choices.find(({ name }) => name === select.value));
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (saving || !loaded || !form.reportValidity()) return;
    const plugin = loaded;
    const changes = Object.fromEntries(readers.map((read) => read()).filter(Boolean));
    if (!Object.keys(changes).length) {
      feedback('没有待保存的修改。');
      return;
    }
    saving = true;
    select.disabled = true;
    submit.disabled = true;
    for (const control of fields.querySelectorAll('input, select')) control.disabled = true;
    feedback('正在保存并更新插件…');
    try {
      const result = await window.ztool.savePluginConfig({ name: plugin.name, generation: plugin.generation, changes });
      if (!result.ok) {
        feedback(result.text, 'error');
        return;
      }
      const { plugins } = await window.ztool.status();
      await refresh(plugins);
      const updated = choices.find(({ name }) => name === plugin.name);
      if (!updated || select.value !== plugin.name) return;
      const stillRequired = result.state === 'configuration-required';
      const message = result.error ? `配置已保存，插件启动失败。${result.error}` : stillRequired
        ? '配置已保存。请补齐必填项或修正标记的配置项。' : '插件配置已保存。';
      await load(updated, message, result.error || stillRequired ? 'error' : 'success');
    } catch {
      feedback('无法保存或读取插件配置，请刷新后确认。', 'error');
    } finally {
      saving = false;
      select.disabled = false;
      submit.disabled = !loaded;
      if (loaded === plugin) for (const control of fields.querySelectorAll('input, select')) control.disabled = false;
      const selected = choices.find(({ name }) => name === select.value);
      if (selected?.generation !== loaded?.generation) await load(selected);
    }
  };
  return { refresh };
}

function renderField(field, container) {
  const { key, type, label, required, value } = field;
  const wrapper = document.createElement('div');
  wrapper.className = 'field';
  const row = document.createElement('label');
  const caption = document.createElement('span');
  caption.textContent = label + (required ? '（必填）' : '');
  const control = document.createElement(type === 'select' ? 'select' : 'input');
  control.id = `plugin-config-field-${key}`;
  row.htmlFor = control.id;
  row.className = type === 'boolean' ? 'config-boolean' : 'field';
  row.append(caption, control);
  wrapper.append(row);
  const help = [field.description];
  let readValue = () => control.value || null;

  if (type === 'select') {
    control.add(new Option('请选择', ''));
    for (const option of field.options) control.add(new Option(option.label, option.value));
  } else {
    control.type = { secret: 'password', url: 'url', number: 'number', integer: 'number', boolean: 'checkbox' }[type] || 'text';
    control.autocomplete = 'off';
    control.spellcheck = false;
    if (field.placeholder) control.placeholder = field.placeholder;
  }
  if (type === 'number' || type === 'integer') {
    control.step = type === 'integer' ? '1' : 'any';
    if (field.min !== undefined) control.min = field.min;
    if (field.max !== undefined) control.max = field.max;
    readValue = () => control.value === '' ? null : control.valueAsNumber;
  } else if (type === 'boolean') {
    control.checked = value === true;
    readValue = () => control.checked;
  } else if (type === 'secret') {
    control.maxLength = 4096;
    if (field.hasValue) control.placeholder = '已保存，留空保留';
    if (field.unreadable) help.push('无法解密原密钥，请重新输入或清除。');
    const clear = document.createElement('input');
    clear.type = 'checkbox';
    if (field.hasValue || field.unreadable) {
      const clearLabel = document.createElement('label');
      clearLabel.className = 'config-boolean';
      clearLabel.append(clear, '清除已保存的密钥');
      clear.onchange = () => { if (clear.checked) control.value = ''; };
      wrapper.append(clearLabel);
    }
    readValue = () => clear.checked ? null : control.value.trim() || undefined;
  }
  if (field.invalid) help.push('原值与当前声明不符，请更新此项。');
  if (type !== 'secret' && type !== 'boolean') control.value = value ?? '';
  if (type === 'text' || type === 'url') control.maxLength = 4096;
  const description = help.filter(Boolean).join(' ');
  if (description) {
    const hint = document.createElement('small');
    hint.id = `${control.id}-help`;
    hint.textContent = description;
    control.setAttribute('aria-describedby', hint.id);
    wrapper.append(hint);
  }
  const initial = readValue();
  let reset;
  if (field.default !== undefined && (field.overridden || field.invalid)) {
    reset = document.createElement('input');
    reset.type = 'checkbox';
    const resetLabel = document.createElement('label');
    resetLabel.className = 'config-boolean';
    resetLabel.append(reset, '恢复默认值');
    wrapper.append(resetLabel);
  }
  container.append(wrapper);
  return () => {
    if (reset?.checked) return [key, null];
    const next = readValue();
    return next !== undefined && (next !== initial || field.invalid) ? [key, next] : null;
  };
}
