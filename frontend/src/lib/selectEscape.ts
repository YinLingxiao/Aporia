/**
 * 下拉列表开着时按 Esc 只关列表：各弹窗和面板都在 window 上听 Esc，不拦住会一起关掉。
 * 在模块加载时就登记，保证排在它们前面；浏览器自己收起列表的默认动作不受影响。
 */
if (typeof window !== "undefined" && typeof CSS !== "undefined" && CSS.supports?.("selector(select:open)")) {
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.querySelector("select:open")) event.stopImmediatePropagation();
  }, true);
}

export {};
