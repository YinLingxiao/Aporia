"use client";

import { useEffect, useRef } from "react";
import { chatApi } from "@/lib/chat/api";
import type { LateSkillWrite } from "@/lib/chat/types";

const REFRESH_MS = 60_000;

/** 对话结束后的复盘没有推送：窗口可见时每分钟问一次有没有新学到的做法，补到原来那条回复下面。 */
export function useSkillWrites(enabled: boolean, onWrites: (writes: LateSkillWrite[]) => void) {
  const cursor = useRef<string | null>(null);
  const deliver = useRef(onWrites);
  useEffect(() => { deliver.current = onWrites; });

  useEffect(() => {
    if (!enabled) return;
    let busy = false;
    const check = async () => {
      if (document.hidden || busy) return;
      busy = true;
      try {
        const news = await chatApi.listSkillWrites(cursor.current);
        cursor.current = news.cursor;
        if (news.writes.length) deliver.current(news.writes);
      } catch { /* 读不到就下次再看 */ } finally {
        busy = false;
      }
    };
    void check();
    const timer = window.setInterval(check, REFRESH_MS);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [enabled]);
}
