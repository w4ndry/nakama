const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('spike', {
  frame: () => ipcRenderer.invoke('spike:frame'),
  stop: () => ipcRenderer.invoke('spike:stop'),
  input: (action, payload) => ipcRenderer.invoke('spike:input', action, payload),
  info: () => ipcRenderer.invoke('spike:info'),
});
