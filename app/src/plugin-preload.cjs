// 插件 UI（webview）专用 preload：只暴露最小桥接 API。
// 主进程校验调用者是插件清单声明的 UI 主页面，并将工具调用限定在该插件内。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ztoolPlugin', {
  /** 调用本插件的工具：callTool('set_wallpaper', { imagePath }) */
  callTool: (tool, args) => ipcRenderer.invoke('ztool-plugin:call', { tool, args }),
  /** 关闭插件 UI，回到主输入界面 */
  close: () => ipcRenderer.send('ztool-plugin:close'),

  // ---- 平台能力（launcher 内嵌 UI 与插件原生窗口通用）----
  /** 打开本插件的原生窗口：mode 'overlay'(全屏遮罩) | 'pin'(小置顶窗) */
  openWindow: (url, mode) => ipcRenderer.invoke('ztool-plugin:open-window', { url, mode }),
  /** 截屏：返回各显示器分块 { bounds, dataURL }，由页面拼接 */
  captureScreen: () => ipcRenderer.invoke('ztool-plugin:capture-screen'),
  /** 可见顶层窗口矩形列表（供单击选窗口） */
  listWindows: () => ipcRenderer.invoke('ztool-plugin:list-windows'),
  /** 写图片到系统剪贴板 */
  clipboardImage: (dataURL) => ipcRenderer.invoke('ztool-plugin:clipboard-image', dataURL),
  /** 弹保存对话框写 PNG，返回 { ok, path } */
  saveImage: (dataURL) => ipcRenderer.invoke('ztool-plugin:save-image', dataURL),
  /** 关闭当前插件原生窗口 */
  closeWindow: () => ipcRenderer.send('ztool-plugin:close-window'),
  /** JIT 文件夹授权：弹系统选目录框，用户选中即授权，返回 { ok, path } */
  requestFolder: (mode) => ipcRenderer.invoke('ztool-plugin:request-folder', { mode }),
  readImage: (path) => ipcRenderer.invoke('ztool-plugin:read-image', path),
  /** LLM 补全（主进程持密钥）：{ messages, tools? } -> { ok, message } */
  complete: (payload) => ipcRenderer.invoke('ztool-plugin:complete', payload),
});
