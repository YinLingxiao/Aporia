"use client";

import { useCallback, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { useI18n } from "@/components/LanguageProvider";
import { ApiError } from "@/lib/api/errors";
import type { Page } from "@/lib/chat/pages";
import { pagesApi } from "@/lib/chat/pagesApi";
import { errorText } from "@/lib/i18n/errors";
import { Markdown } from "../chat/Markdown";
import styles from "./PagePaper.module.css";

export type PageExportKind = "pdf" | "docx" | "md";

/* 打印时只留这份页面：CSS Modules 不允许纯全局选择器，所以这段规则内联挂载。
   color-scheme 也要改回浅色，否则深色主题下纸的四边是黑的；桌面端的页边还会透出窗口底色，
   所以纸本身（@page）也要铺白。 */
const PRINT_CSS = `
@media print {
  @page { size: A4; margin: 18mm 16mm; background: #fff; @bottom-center { content: counter(page); font: 9pt sans-serif; color: #777; } }
  body > *:not([data-print-page]) { display: none !important; }
  html, body { height: auto !important; overflow: visible !important; background: #fff !important; color-scheme: light !important; }
}`;

const pause = (ms: number) => new Promise<void>((done) => { window.setTimeout(done, ms); });

/** 字体和交互图示都排好了再打印；图示迟迟不好也不一直等 */
async function settled(paper: HTMLElement): Promise<void> {
  await document.fonts?.ready;
  for (let waited = 0; waited < 4000; waited += 100) {
    if ([...paper.querySelectorAll("iframe")].every((frame) => frame.dataset.measured)) break;
    await pause(100);
  }
  await pause(80);
}

/** 浏览器里走系统的打印窗口，由用户选“另存为 PDF” */
function printInBrowser(title: string): Promise<void> {
  return new Promise((done) => {
    const before = document.title;
    document.title = title; // 另存为 PDF 时的默认文件名
    window.addEventListener("afterprint", () => { document.title = before; done(); }, { once: true });
    window.print();
  });
}

/** 导出一页。返回值里的 paper 要放进界面：导出 PDF 时它是那份浅色、按 A4 排的页面。 */
export function usePageExport(notify: (toast: { tone: "info" | "error"; title: string; description?: string }) => void): {
  busy: boolean;
  exportPage: (page: Page, kind: PageExportKind) => Promise<void>;
  paper: ReactNode;
} {
  const { lang, t, tx } = useI18n();
  const [printing, setPrinting] = useState<Page | null>(null);
  const [busy, setBusy] = useState(false);
  const paperRef = useRef<HTMLDivElement>(null);
  const running = useRef(false);

  const exportPage = useCallback(async (page: Page, kind: PageExportKind) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      if (kind !== "pdf") {
        await pagesApi.download(page, kind, page.seq);
        return;
      }
      // 要立刻渲染出来：晚一拍去打印，得到的就是一张白纸
      flushSync(() => setPrinting(page));
      if (!paperRef.current) throw new Error(tx("页面还没排好，请再试一次。"));
      await settled(paperRef.current);
      if (window.knowgap?.savePdf) {
        const result = await window.knowgap.savePdf(page.title);
        if (result.error) throw new Error(result.error);
        if (result.saved) notify({ tone: "info", title: tx("已保存为 PDF") });
      } else {
        await printInBrowser(page.title);
      }
    } catch (error) {
      notify({ tone: "error", title: tx("没能导出"), description: error instanceof ApiError ? errorText(error, t, lang) : (error as Error).message });
    } finally {
      setPrinting(null);
      setBusy(false);
      running.current = false;
    }
  }, [lang, notify, t, tx]);

  const paper = printing && createPortal(
    <div ref={paperRef} className={styles.paper} data-paper data-print-page aria-hidden>
      <style>{PRINT_CSS}</style>
      <PageArticle title={printing.title} content={printing.content} />
    </div>,
    document.body,
  );
  return { busy, exportPage, paper };
}

/** 页面的正文：阅读页和导出的 PDF 用同一套排版 */
export function PageArticle({ title, content }: { title: string; content: string }) {
  return (
    <article className={styles.article}>
      <h1 className={styles.title}>{title}</h1>
      <Markdown text={content} />
    </article>
  );
}
