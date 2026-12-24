"use client";

import { cloneElement, createContext, Fragment, useRef, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import { useLeaving } from "@/hooks/useLeaving";

export const LeavingContext = createContext(false);

/**
 * 包住 `{条件 && <弹窗/>}`：条件不成立后，把关闭前那一刻的画面多留一小会儿。
 * 里面是组件时由它读 LeavingContext 自己淡出；里面直接是元素时传 mark，由这里加上退场标记。
 */
export function Leave({ mark, children }: { mark?: "fade" | "right"; children: ReactNode }) {
  const { value, leaving } = useLeaving(children);
  // 淡出途中又打开时换一个新的，不沿用上一次填到一半的内容
  const round = useRef({ open: false, count: 0 });
  const open = Boolean(children);
  if (open !== round.current.open) round.current = { open, count: round.current.count + (open ? 1 : 0) };
  const shown = mark && leaving
    ? cloneElement(value as ReactElement<HTMLAttributes<HTMLElement> & { "data-leaving"?: string }>, { "data-leaving": mark, inert: true })
    : value;
  return <LeavingContext.Provider value={leaving}><Fragment key={round.current.count}>{shown}</Fragment></LeavingContext.Provider>;
}
