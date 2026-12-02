export function initPermissions() {
  const list = document.getElementById('permissions-list');
  const feedback = document.getElementById('permission-feedback');
  let request = 0;
  let busy = false;
  let filterName = null; // 抽屉模式：只渲染右键选中的插件

  function element(tag, text, className) {
    const item = document.createElement(tag);
    item.textContent = text;
    if (className) item.className = className;
    return item;
  }

  async function refresh(onlyName) {
    if (onlyName !== undefined) filterName = onlyName;
    const current = ++request;
    try {
      const { plugins } = await window.ztool.permissions();
      if (request !== current) return;
      const shown = filterName ? plugins.filter((p) => p.name === filterName) : plugins;
      list.replaceChildren();
      if (!shown.length) list.append(element('p', '暂无插件。', 'notice'));
      for (const plugin of shown) render(plugin);
    } catch {
      if (request === current) feedback.textContent = '无法读取插件权限。';
    }
  }

  async function decide(plugin, scope, allow) {
    if (busy) return;
    busy = true;
    feedback.textContent = '';
    for (const control of list.querySelectorAll('button, input')) control.disabled = true;
    try {
      const result = await window.ztool.decidePermission({ name: plugin.name, generation: plugin.generation, scope, allow });
      if (!result.ok) feedback.textContent = result.text;
    } catch {
      feedback.textContent = '无法修改插件权限。';
    } finally {
      busy = false;
      await refresh();
    }
  }

  function render(plugin) {
    const box = element('div', '', 'permission-card');
    const head = element('div', '', 'permission-head');
    const disabled = plugin.state === 'disabled';
    const unsupported = plugin.state === 'unsupported';
    const pending = plugin.state === 'pending';
    const badge = unsupported ? '当前平台不可用' : disabled ? '未启用' : pending ? '等待披露' : plugin.state === 'error' ? '加载失败' : '已启用';
    head.append(element('strong', plugin.displayName), element('span', badge, 'permission-badge'));
    if (!unsupported && !pending) {
      const actions = element('div', '', 'permission-actions');
      const labels = disabled
        ? [[plugin.permissions.length ? '启用并允许' : '启用', true]]
        : plugin.permissions.length ? [['全部允许', true], ['停用并撤销', false]] : [['停用', false]];
      for (const [label, allow] of labels) {
        const button = element('button', label, 'button secondary');
        button.type = 'button';
        button.disabled = busy;
        button.onclick = () => decide(plugin, undefined, allow);
        actions.append(button);
      }
      head.append(actions);
    }
    box.append(head);
    if (plugin.error) box.append(element('p', plugin.error, 'muted'));
    for (const scope of plugin.permissions) {
      const meta = plugin.scopeInfo[scope];
      const row = element('label', '', 'checkbox permission-row');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = meta.granted;
      checkbox.indeterminate = !meta.requested && !disabled && !unsupported;
      checkbox.disabled = busy || unsupported || disabled || pending;
      checkbox.onchange = () => decide(plugin, scope, checkbox.checked);
      const state = meta.granted ? '已允许' : meta.requested ? '已拒绝' : '未申请';
      row.append(checkbox, element('span', meta.label + ' · ' + state + (meta.detail ? ' · ' + meta.detail : '')));
      box.append(row);
    }
    list.append(box);
  }

  const folderButton = document.getElementById('open-plugins-folder');
  if (folderButton) folderButton.onclick = async () => {
    try {
      feedback.textContent = await window.ztool.openPluginsFolder();
    } catch {
      feedback.textContent = '无法打开插件目录。';
    }
  };
  return { refresh };
}
