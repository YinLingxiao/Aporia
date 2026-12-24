"use client";

import { useEffect, useRef, type RefObject } from "react";

/** 点在这些东西上是在操作它们，不算“点空白处”。自己处理点击的区域加 data-keep-panel。 */
const INTERACTIVE = [
  "a", "button", "input", "textarea", "select", "label", "summary", "iframe", "canvas", "audio", "video",
  "[contenteditable='true']", "[draggable='true']", "[role='button']", "[role='option']", "[role='tab']",
  "[role='checkbox']", "[role='menu']", "[role='dialog']", "[role='toolbar']", "[data-keep-panel]",
].join(",");
/** 有菜单或弹窗开着时，这一下先用来关它们 */
const POPUP = "[role='menu'], [aria-haspopup][aria-expanded='true'], dialog[open], [aria-modal='true']";
const DRAG_DISTANCE = 5;

interface Layer {
  panel: RefObject<HTMLElement | null>;
  dismiss: () => void;
  escape: boolean;
}

/** 后打开的在后面；一次点击或一次 Esc 只关最上面的一层 */
const layers: Layer[] = [];
let press: { x: number; y: number; busy: boolean } | null = null;
let escapeBusy = false;

/** 有没有菜单或弹窗开着；非模态的小提示（role=dialog 但没有 aria-modal）不算 */
export const popupOpen = () => document.querySelector(POPUP) !== null;
const hasSelection = () => Boolean(window.getSelection?.()?.toString());

/** 点在文字上多半是想选字（比如双击选词），行内的空白才算空白 */
function onText(event: MouseEvent): boolean {
  const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
  const node = range?.startContainer;
  if (!node || node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) return false;
  const text = document.createRange();
  text.selectNodeContents(node);
  return [...text.getClientRects()].some((rect) => event.clientX >= rect.left && event.clientX <= rect.right
    && event.clientY >= rect.top && event.clientY <= rect.bottom);
}

function onPointerDown(event: PointerEvent) {
  press = { x: event.clientX, y: event.clientY, busy: popupOpen() || hasSelection() };
}

// 捕获阶段判断：这一下如果会打开或切换别的内容，此时界面还没变
function onClick(event: MouseEvent) {
  const start = press;
  press = null;
  const top = layers.at(-1);
  const target = event.target;
  if (!top || !(target instanceof Element) || event.button !== 0) return;
  if (start?.busy || (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_DISTANCE)) return;
  // 侧栏、弹窗和浮层都在 main 外面
  if (!target.closest("main") || top.panel.current?.contains(target)) return;
  if (target.closest(INTERACTIVE) || hasSelection() || onText(event)) return;
  top.dismiss();
}

function onEscapeCapture(event: KeyboardEvent) {
  if (event.key === "Escape") escapeBusy = popupOpen();
}

function onEscape(event: KeyboardEvent) {
  const top = layers.at(-1);
  if (event.key !== "Escape" || !top?.escape || escapeBusy || event.defaultPrevented || event.isComposing) return;
  top.dismiss();
}

function listen(add: boolean) {
  const method = add ? "addEventListener" : "removeEventListener";
  document[method]("pointerdown", onPointerDown as EventListener, true);
  document[method]("click", onClick as EventListener, true);
  window[method]("keydown", onEscapeCapture as EventListener, true);
  window[method]("keydown", onEscape as EventListener);
}

/**
 * 侧面板除了自己的 ×，再支持点主界面空白处和按 Esc 关闭。
 * 打字、点按钮或链接、选文字、拖文件都不会关掉它。
 */
export function useDismissablePanel(
  open: boolean, panel: RefObject<HTMLElement | null>, onDismiss: () => void, { escape = true }: { escape?: boolean } = {},
) {
  const latest = useRef(onDismiss);
  useEffect(() => { latest.current = onDismiss; });
  useEffect(() => {
    if (!open) return;
    const layer: Layer = { panel, dismiss: () => latest.current(), escape };
    if (layers.push(layer) === 1) listen(true);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (layers.length === 0) listen(false);
    };
  }, [open, panel, escape]);
}
