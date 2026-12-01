// 插件 UI（webview）专用 preload：只暴露最小桥接 API。
// 主进程校验调用者是插件清单声明的 UI 主页面，并将工具调用限定在该插件内。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ztoolPlugin', {
  /** 调用本插件的工具：callTool('set_wallpaper', { imagePath }) */
  callTool: (tool, args) => ipcRenderer.invoke('ztool-plugin:call', { tool, args }),
  /** 关闭插件 UI，回到主输入界面 */
  close: () => ipcRenderer.send('ztool-plugin:close'),
});
