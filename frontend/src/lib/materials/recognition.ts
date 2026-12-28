"use client";

import { useEffect, useReducer, useRef } from "react";
import { recalledFile, rememberFile } from "@/components/chat/FileCard";
import { attachmentApi } from "@/lib/chat/attachments";

const POLL_MS = 1500;

/** 有资料的图片还在后台识别时，隔一会儿刷新一次；识别完就停。 */
export function usePollWhile(active: boolean, tick: () => Promise<unknown>) {
  const latest = useRef(tick);
  useEffect(() => { latest.current = tick; });
  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer = 0;
    const next = () => {
      timer = window.setTimeout(() => {
        void latest.current().catch(() => undefined).finally(() => { if (live) next(); });
      }, POLL_MS);
    };
    next();
    return () => { live = false; window.clearTimeout(timer); };
  }, [active]);
}

/** 文件卡片：图片识别完后更新页数、说明，去掉「图片识别中」 */
export function useFileRecognition(ids: string[]) {
  const [, refresh] = useReducer((version: number) => version + 1, 0);
  const waiting = ids.filter((id) => recalledFile(id)?.recognizing);
  usePollWhile(waiting.length > 0, async () => {
    const results = await Promise.allSettled(waiting.map((id) => attachmentApi.info(id)));
    let changed = false;
    results.forEach((result, index) => {
      const file = recalledFile(waiting[index]);
      if (!file) return;
      if (result.status === "fulfilled" && !result.value.recognizing) rememberFile(result.value);
      // 资料已经删掉：不再等它
      else if (result.status === "rejected" && (result.reason as { status?: number })?.status === 404) rememberFile({ ...file, recognizing: false });
      else return;
      changed = true;
    });
    if (changed) refresh();
  });
}
