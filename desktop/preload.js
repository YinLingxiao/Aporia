const { contextBridge, ipcRenderer, webFrame, webUtils } = require("electron");

// 主窗口里“打开某个对话”的订阅者；没有订阅者时退回为刷新页面，
// 由前端从 localStorage 恢复快问浮窗预先写好的活动对话。
const openConversationListeners = new Set();

ipcRenderer.on("open-conversation", (_event, conversationId) => {
  if (openConversationListeners.size === 0) {
    window.location.reload();
    return;
  }
  for (const listener of openConversationListeners) listener(conversationId);
});

const quickShownListeners = new Set();
ipcRenderer.on("quick-shown", () => {
  for (const listener of quickShownListeners) listener();
});

const TRAY_COMMANDS = new Set(["open-agenda", "quick-ask"]);

// Fixed channels only: no renderer-supplied IPC name, feed URL or installer path.
const updater = {
  getState: () => ipcRenderer.invoke("updater:get-state"),
  check: (options) => ipcRenderer.invoke("updater:check", options),
  // 只转发固定的 { quick: true }，页面传的其它任何东西都不带进主进程
  install: (options) => (options?.quick === true ? ipcRenderer.invoke("updater:install", { quick: true }) : ipcRenderer.invoke("updater:install")),
  onState: (listener) => {
    if (typeof listener !== "function") throw new TypeError("更新监听器必须是函数");
    const handler = (_event, state) => listener(state);
    ipcRenderer.on("updater:state", handler);
    return () => ipcRenderer.removeListener("updater:state", handler);
  },
};

// 上传文件在电脑上的原件。页面只能交出用户亲手选的 File 对象，路径在这里取，直接交给主进程，不返回给页面，
// 也没有接受路径字符串的入口。
const localFiles = {
  link: async (file, materialId) => {
    const target = webUtils.getPathForFile(file); // 截图粘贴、程序生成的文件没有位置，得到空串
    return target ? ipcRenderer.invoke("local-files:link", target, materialId) : false;
  },
  sync: (materialIds) => ipcRenderer.invoke("local-files:sync", materialIds),
  status: (fileId) => ipcRenderer.invoke("local-files:status", fileId),
  writeBack: (fileId) => ipcRenderer.invoke("local-files:write-back", fileId),
  undo: (fileId) => ipcRenderer.invoke("local-files:undo", fileId),
};

// 页面先把要导出的那一份排好，主进程只负责打印当前窗口和存文件；名字只用作默认文件名
const savePdf = (name) => ipcRenderer.invoke("pdf:save", String(name));

function dispatchOnPage(type, detail) {
  const init = detail === undefined ? "" : `, { detail: ${JSON.stringify(detail)} }`;
  void webFrame.executeJavaScript(
    `window.dispatchEvent(new CustomEvent(${JSON.stringify(type)}${init}))`,
  ).catch(() => {});
}

ipcRenderer.on("tray-command", (_event, command) => {
  if (!TRAY_COMMANDS.has(command)) return;
  dispatchOnPage("knowgap:tray-command", command);
  if (command === "open-agenda") dispatchOnPage("knowgap:open-agenda");
});

contextBridge.exposeInMainWorld("knowgap", {
  // Only the main window reserves title-bar space; the transparent quick panel
  // uses the same preload, but must stay frameless and keep its original height.
  windowChrome: process.argv.includes("--knowgap-main-window") ? { platform: process.platform } : undefined,
  selectFolder: (defaultPath) => ipcRenderer.invoke("select-folder", defaultPath),
  setTheme: (theme) => ipcRenderer.invoke("set-theme", theme),
  onOpenConversation: (listener) => {
    openConversationListeners.add(listener);
    return () => openConversationListeners.delete(listener);
  },
  quick: {
    hide: () => ipcRenderer.invoke("quick-hide"),
    resize: (height) => ipcRenderer.invoke("quick-resize", height),
    shortcut: () => ipcRenderer.invoke("quick-shortcut"),
    openInMain: (conversationId) => ipcRenderer.invoke("open-in-main", conversationId),
    onShown: (listener) => {
      quickShownListeners.add(listener);
      return () => quickShownListeners.delete(listener);
    },
  },
  showMain: () => {
    void ipcRenderer.invoke("show-main");
  },
  setTrayStatus: (status) => {
    void ipcRenderer.invoke("set-tray-status", status);
  },
  getDesktopSettings: () => ipcRenderer.invoke("get-desktop-settings"),
  setDesktopSettings: (patch) => ipcRenderer.invoke("set-desktop-settings", patch),
  updater,
  localFiles,
  savePdf,
});
