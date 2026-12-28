"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  SCHEDULES_CHANGED_EVENT, isBusy, isUnread, schedulesApi, type Schedule, type ScheduleRun,
} from "@/lib/chat/schedules";

const IDLE_MS = 20_000;
const BUSY_MS = 2_500;
/** 隔了太久才看到的只标未读，不再弹通知 */
const NOTIFY_WITHIN_MS = 15 * 60_000;

/** 同一次运行只弹一次，开着几个窗口也一样 */
function notifyOnce(run: ScheduleRun, title: string, onOpen: () => void) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const key = `knowgap:schedule-run:${run.id}`;
  const show = () => {
    try {
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, "1");
    } catch { /* 存储不可用时可能多弹一次 */ }
    const notification = new Notification(title, { body: run.excerpt, tag: key });
    notification.onclick = () => {
      const desktop = (window as unknown as { knowgap?: { showMain?: () => void } }).knowgap;
      try { desktop?.showMain?.(); } finally {
        window.focus();
        onOpen();
        notification.close();
      }
    };
  };
  if (navigator.locks) void navigator.locks.request(key, show);
  else show();
}

export function useSchedules({ enabled, open, onActivity, onOpenAssistant }: {
  enabled: boolean;
  /** 助理对话正显示在主区域 */
  open: boolean;
  /** 有任务开始或结束，助理对话里可能有新消息 */
  onActivity: () => void;
  onOpenAssistant: () => void;
}) {
  const [items, setItems] = useState<Schedule[] | null>(null);
  const known = useRef<Schedule[] | null>(null);
  const revision = useRef(0);
  const latest = useRef({ open, onActivity, onOpenAssistant });
  latest.current = { open, onActivity, onOpenAssistant };

  const accept = useCallback((next: Schedule[]) => {
    const previous = known.current;
    known.current = next;
    setItems(next);
    const mark = (list: Schedule[]) => list.map((item) => `${item.lastRun?.id}:${item.lastRun?.state}`).sort().join();
    if (previous && mark(previous) !== mark(next)) latest.current.onActivity();
    const unread = next.filter(isUnread);
    if (!unread.length) return;
    if (latest.current.open && document.hasFocus()) {
      void schedulesApi.seen().then(() => {
        known.current = known.current?.map((item) => (item.lastRun ? { ...item, lastRun: { ...item.lastRun, seen: true } } : item)) ?? null;
        setItems(known.current);
      }).catch(() => undefined);
      return;
    }
    for (const { title, lastRun } of unread) {
      if (lastRun?.state === "done" && Date.now() - Date.parse(lastRun.finishedAt ?? "") < NOTIFY_WITHIN_MS) {
        notifyOnce(lastRun, title, () => latest.current.onOpenAssistant());
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    const version = ++revision.current;
    try {
      const next = await schedulesApi.list();
      if (version === revision.current) accept(next);
    } catch { /* 后台轮询：连不上就等下一次 */ }
  }, [accept]);

  const busy = Boolean(items?.some(isBusy));
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => void refresh(), busy ? BUSY_MS : IDLE_MS);
    return () => window.clearInterval(timer);
  }, [busy, enabled, refresh]);

  // 打开助理就算看过了
  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, open, refresh]);

  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    window.addEventListener(SCHEDULES_CHANGED_EVENT, onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(SCHEDULES_CHANGED_EVENT, onFocus);
      revision.current += 1;
    };
  }, [enabled, refresh]);

  // 浏览器只允许在点按时申请通知权限
  const wanted = Boolean(items?.length);
  useEffect(() => {
    if (!wanted || !("Notification" in window) || Notification.permission !== "default") return;
    const ask = () => { void Notification.requestPermission().catch(() => undefined); };
    window.addEventListener("pointerdown", ask, { once: true });
    return () => window.removeEventListener("pointerdown", ask);
  }, [wanted]);

  return { items, refresh, unread: Boolean(items?.some(isUnread)) };
}
