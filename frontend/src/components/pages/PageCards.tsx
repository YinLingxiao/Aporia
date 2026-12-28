"use client";

import { FileText, PencilLine } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { openPage, type PageRef } from "@/lib/chat/pages";
import { Markdown } from "../chat/Markdown";
import styles from "./PageCards.module.css";

/** 页面开头的样子：越往下越淡，看不全的部分点开再读 */
export function PageExcerpt({ text }: { text: string }) {
  return (
    <span className={styles.excerpt} aria-hidden inert>
      <Markdown text={text} renderWidgets={false} />
    </span>
  );
}

/** 回复里生成或改过的页面：新写的露出开头，改过的只占一行 */
export function PageCards({ pages }: { pages: PageRef[] }) {
  const { tx } = useI18n();
  return (
    <div className={styles.list}>
      {pages.map((page) => (page.action === "created" ? (
        <button key={page.id} type="button" className={styles.card} onClick={() => openPage(page.id)}
          aria-label={tx("打开页面《{title}》", { title: page.title })}>
          <span className={styles.head}>
            <FileText size={15} aria-hidden />
            <span className={styles.title}>{page.title}</span>
            <span className={styles.open}>{tx("打开")}</span>
          </span>
          <PageExcerpt text={page.excerpt} />
        </button>
      ) : (
        <button key={page.id} type="button" className={styles.row} onClick={() => openPage(page.id)}>
          <PencilLine size={14} aria-hidden />
          <span className={styles.title}>{tx("已更新《{title}》", { title: page.title })}</span>
          {page.changes > 0 && <span className={styles.count}>{tx("改了 {count} 处", { count: page.changes })}</span>}
          <span className={styles.open}>{tx("打开")}</span>
        </button>
      )))}
    </div>
  );
}
