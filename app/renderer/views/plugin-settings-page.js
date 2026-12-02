// 插件设置独立窗口页：单插件的权限 + 运行配置
import { initPermissions } from './permissions.js';
import { initPluginConfig } from './plugin-config.js';

const permissions = initPermissions();
const pluginConfig = initPluginConfig();
let current = null;

async function show(name) {
  current = name;
  document.getElementById('settings-title').textContent = `${name} · 设置`;
  const { plugins } = await window.ztool.status();
  const plugin = plugins.find((p) => p.name === name);
  document.getElementById('settings-title').textContent = `${plugin?.displayName || name} · 设置`;
  // 无配置声明的插件不显示配置节（避免串显其他插件的字段）
  document.getElementById('plugin-config-section').hidden = !plugin?.configurable;
  permissions.refresh(name);
  pluginConfig.refresh(plugins, name);
}

window.ztool.onSettingsPlugin(show);
window.ztool.onStatusChanged(() => { if (current) show(current); });
document.getElementById('settings-close').addEventListener('click', () => window.ztool.closeSettings());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.ztool.closeSettings();
});
