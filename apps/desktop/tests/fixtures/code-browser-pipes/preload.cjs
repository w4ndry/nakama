const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("fixture", {
  frame: (id) => ipcRenderer.invoke("fixture:frame", id),
  take: (id) => ipcRenderer.invoke("fixture:take", id),
  type: (id, key) => ipcRenderer.invoke("fixture:type", id, key),
  handBack: (id) => ipcRenderer.invoke("fixture:hand-back", id),
});
