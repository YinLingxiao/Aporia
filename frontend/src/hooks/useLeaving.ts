"use client";

import { useEffect, useRef, useState } from "react";
import { motionReduced } from "@/lib/motion";

/** 和 globals.css 的 --t-hover 一致；[data-leaving] 的淡出要在这段时间里播完 */
const LEAVE_MS = 160;

/**
 * 弹窗和侧面板的退场：状态立刻关掉，内容按最后一次的样子多留一小会儿淡出。
 * 用返回的 value 渲染，leaving 时给最外层加 data-leaving 和 inert。
 */
export function useLeaving<T>(value: T | null | undefined | false): { value: T | null; leaving: boolean } {
  const open = Boolean(value);
  const last = useRef<T | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  const [leaving, setLeaving] = useState(false);
  if (value) last.current = value;
  if (open !== wasOpen) {
    setWasOpen(open);
    setLeaving(!open && !motionReduced());
  }

  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => { last.current = null; setLeaving(false); }, LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  return { value: value || (leaving ? last.current : null), leaving: leaving && !open };
}
