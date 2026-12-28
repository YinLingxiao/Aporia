"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { createMaterialClient } from "@/lib/api/material-client";
import styles from "./MaterialCover.module.css";

type Cover = { image: string | null; text: string };

// 同一次打开里每个版本只取一次，来回切筛选不闪
const loaded = new Map<string, Cover>();

/** 资料卡片的封面：PDF 显示首页，其他格式显示开头几行字；滚到眼前才去取，取不到就用类型图标。 */
export function MaterialCover({ id: materialId, version, client, fallback }: {
  id: string;
  /** 内容变了就换（如写回后文件大小变化） */
  version: number;
  client: Pick<ReturnType<typeof createMaterialClient>, "cover">;
  fallback: ReactNode;
}) {
  const id = `${materialId}:${version}`;
  const ref = useRef<HTMLDivElement>(null);
  const [cover, setCover] = useState<Cover | null>(() => loaded.get(id) ?? null);

  useEffect(() => {
    const node = ref.current;
    if (cover || !node) return;
    let live = true;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      client.cover(materialId).then((next) => {
        loaded.set(id, next);
        if (live) setCover(next);
      }).catch(() => undefined);
    }, { rootMargin: "200px" });
    observer.observe(node);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [client, cover, id, materialId]);

  return (
    <div ref={ref} className={styles.cover} aria-hidden>
      {cover?.image
        // eslint-disable-next-line @next/next/no-img-element -- 后端现画的 data URL，不需要图片优化
        ? <img src={cover.image} alt="" className={styles.page} draggable={false} />
        : cover?.text.trim() ? <div className={styles.text}>{cover.text.replace(/^#{1,6}\s+/gm, "")}</div> : fallback}
    </div>
  );
}
