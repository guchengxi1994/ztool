const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ztool', {
  run: (text) => ipcRenderer.invoke('ztool:run', text),
  status: () => ipcRenderer.invoke('ztool:status'),
  hide: () => ipcRenderer.invoke('ztool:hide'),
  setView: (view) => ipcRenderer.invoke('ztool:view', view),
  getSettings: () => ipcRenderer.invoke('ztool:settings'),
  saveSettings: (values) => ipcRenderer.invoke('ztool:save-settings', values),
  testSettings: (values) => ipcRenderer.invoke('ztool:test-settings', values),
  activity: (options) => ipcRenderer.invoke('ztool:activity', options),
  permissions: () => ipcRenderer.invoke('ztool:permissions'),
  pluginConfig: (selection) => ipcRenderer.invoke('ztool:plugin-config', selection),
  savePluginConfig: (payload) => ipcRenderer.invoke('ztool:save-plugin-config', payload),
  openPluginsFolder: () => ipcRenderer.invoke('ztool:open-plugins-folder'),
  decidePermission: (payload) => ipcRenderer.invoke('ztool:permission-decide', payload),
  onShown: (cb) => ipcRenderer.on('ztool:shown', () => cb()),
  onStatusChanged: (cb) => ipcRenderer.on('ztool:status-changed', () => cb()),
  onExitPluginUI: (cb) => ipcRenderer.on('ztool:exit-plugin-ui', (_event, generation) => cb(generation)),
  onOpenPluginUI: (cb) => ipcRenderer.on('ztool:open-plugin-ui', (_e, name) => cb(name)),
});
