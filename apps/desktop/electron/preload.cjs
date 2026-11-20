const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("roughcut", {
  runtimeStatus: (request) => ipcRenderer.invoke("runtime:status", request),
  installDependencies: (request) => ipcRenderer.invoke("runtime:install", request),
  cancelOperation: () => ipcRenderer.invoke("operation:cancel"),
  showLogs: () => ipcRenderer.invoke("diagnostics:show-logs"),
  reportError: (report) => ipcRenderer.invoke("diagnostics:renderer-error", report),
  chooseVideo: (request) => ipcRenderer.invoke("video:choose", request),
  appendAudioFile: (request) => ipcRenderer.invoke("source:append-file", request),
  appendVideoFile: (request) => ipcRenderer.invoke("source:append-video", request),
  syncRecorderAudio: (request) => ipcRenderer.invoke("source:sync-audio", request),
  recording: {
    permission: () => ipcRenderer.invoke("recording:permission"),
    openSettings: () => ipcRenderer.invoke("recording:open-settings"),
    start: () => ipcRenderer.invoke("recording:start"),
    startTake: (request) => ipcRenderer.invoke("recording:start-take", request),
    append: (request) => ipcRenderer.invoke("recording:append", request),
    stopTake: (request) => ipcRenderer.invoke("recording:stop-take", request),
    discardTake: (request) => ipcRenderer.invoke("recording:discard-take", request),
    close: (request) => ipcRenderer.invoke("recording:close", request),
    finish: (request) => ipcRenderer.invoke("recording:finish", request),
  },
  preparePreview: (request) => ipcRenderer.invoke("video:prepare-preview", request),
  waveform: (request) => ipcRenderer.invoke("video:waveform", request),
  listProxies: (request) => ipcRenderer.invoke("storage:list-proxies", request),
  deleteProxies: (request) => ipcRenderer.invoke("storage:delete-proxies", request),
  analyze: (request) => ipcRenderer.invoke("video:analyze", request),
  saveSession: (session) => ipcRenderer.invoke("session:save", session),
  autosaveSession: (session) => ipcRenderer.invoke("session:autosave", session),
  closeSession: (request) => ipcRenderer.invoke("session:close", request),
  recoverSession: () => ipcRenderer.invoke("session:recover"),
  loadSession: () => ipcRenderer.invoke("session:load"),
  finishSessionFlush: () => ipcRenderer.send("session:flush-complete"),
  onSessionFlushRequest: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("session:flush-request", handler);
    return () => ipcRenderer.removeListener("session:flush-request", handler);
  },
  exportProject: (request) => ipcRenderer.invoke("project:export", request),
  onProgress: (listener) => {
    const handler = (_event, update) => listener(update);
    ipcRenderer.on("operation:progress", handler);
    return () => ipcRenderer.removeListener("operation:progress", handler);
  },
});
