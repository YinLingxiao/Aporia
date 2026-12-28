"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { motionReduced } from "@/lib/motion";

/** 还在写的一条已经这么长，就先发出来接着写，不让人对着「正在输入」干等 */
const LONG_BUBBLE = 180;
/** 剩下的条数超过这个，就越发越快 */
const RUSH_AFTER = 3;

/** 「打出」下一条要停多久：短句快，长句慢一点，但不超过读完上一条的时间 */
export function typingDelay(chars: number, remaining = 1): number {
  const pause = Math.min(1700, Math.max(650, 450 + chars * 16));
  return remaining > RUSH_AFTER ? pause * RUSH_AFTER / remaining : pause;
}

/** 现在可以发出几条：还没写完的最后一条先留着 */
export function readyBubbles(total: number, live: boolean, lastLength: number): number {
  return live && lastLength < LONG_BUBBLE ? Math.max(0, total - 1) : total;
}

interface PacedBubbles {
  /** 放气泡的容器；每个直接子元素是一条 */
  stack: () => Element | null | undefined;
  text: string;
  live: boolean;
  /** 眼看着生成的回复才一条条发；翻看旧消息直接全部显示 */
  fresh: boolean;
  /** 已经有了更新的消息，剩下的不再慢慢发 */
  rush: boolean;
  /** 正在选中文字：先别动版面 */
  paused: boolean;
  onSettled: () => void;
}

/**
 * 助理像人发消息：写完一条发一条，中间显示「正在输入」。
 * 返回可以显示的条数（Infinity 表示不限制），以及要不要显示「正在输入」。
 */
export function usePacedBubbles({ stack, text, live, fresh, rush, paused, onSettled }: PacedBubbles): { limit: number; typing: boolean } {
  const [shown, setShown] = useState(live || fresh ? 0 : Infinity);
  const [total, setTotal] = useState(0);
  const lastAt = useRef<number | null>(null);
  const settled = useRef(onSettled);
  useEffect(() => { settled.current = onSettled; });

  useLayoutEffect(() => {
    if (shown === Infinity || paused) return;
    const items = Array.from(stack()?.children ?? []);
    setTotal(items.length);
    const length = (index: number) => items[index]?.textContent?.length ?? 0;
    const ready = readyBubbles(items.length, live, length(items.length - 1));
    // 切走再回来时，已经写好的部分不重新发一遍
    const catchUp = lastAt.current === null && !fresh;
    lastAt.current ??= Date.now();
    if (!live && shown >= items.length) { settled.current(); setShown(Infinity); return; }
    if (shown >= ready) return;
    if (catchUp || rush || motionReduced()) { setShown(ready); return; }
    const wait = shown === 0 ? 0 : lastAt.current + typingDelay(length(shown), ready - shown) - Date.now();
    const timer = window.setTimeout(() => {
      lastAt.current = Date.now();
      setShown((count) => count + 1);
    }, Math.max(0, wait));
    return () => window.clearTimeout(timer);
  }, [stack, text, live, fresh, rush, paused, shown]);

  return { limit: shown, typing: shown !== Infinity && (total === 0 || shown < total) };
}
