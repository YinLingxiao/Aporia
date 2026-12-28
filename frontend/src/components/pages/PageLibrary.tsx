"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FileText, MoreHorizontal, PanelLeftOpen, Search, X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { ApiError, toApiError } from "@/lib/api/errors";
import { openPage, PAGE_CHANGED_EVENT, type PageSummary } from "@/lib/chat/pages";
import { pagesApi } from "@/lib/chat/pagesApi";
import type { Subject } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { errorText } from "@/lib/i18n/errors";
import { formatRelativeTime } from "@/lib/labels";
import library from "../MaterialLibrary.module.css";
import { FolderNameInput } from "../materials/FolderNameInput";
import { PageExcerpt } from "./PageCards";
import { usePageExport, type PageExportKind } from "./usePageExport";
import styles from "./PageLibrary.module.css";

type Notify = Parameters<typeof usePageExport>[0];

/** 资料库里的“页面”：AI 写过的页面都在这里，对话删了也还在 */
export function PageLibrary({ tabs, subjects, sidebarOpen, onOpenSidebar, onNotify }: {
  tabs: ReactNode;
  subjects: Subject[];
  sidebarOpen: boolean;
  onOpenSidebar: () => void;
  onNotify: Notify;
}) {
  const { lang, t, tx } = useI18n();
  const [pages, setPages] = useState<PageSummary[] | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("all");
  const [menuId, setMenuId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { busy, exportPage, paper } = usePageExport(onNotify);

  const refresh = useCallback(async () => {
    try {
      setPages(await pagesApi.list());
      setFailure(null);
    } catch (error) {
      setFailure(toApiError(error));
    }
  }, []);
  useEffect(() => {
    void refresh();
    const changed = () => void refresh();
    window.addEventListener(PAGE_CHANGED_EVENT, changed);
    return () => window.removeEventListener(PAGE_CHANGED_EVENT, changed);
  }, [refresh]);

  useEffect(() => {
    if (!menuId) return;
    setConfirming(false);
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element;
      if (!menu.current?.contains(target) && !target.closest("[data-page-menu]")) setMenuId(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuId(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuId]);

  const spaces = useMemo(() => new Map(subjects.map((subject) => [subject.id, subject])), [subjects]);
  const all = pages ?? [];
  const usedSpaces = subjects.filter((subject) => all.some((page) => page.subjectId === subject.id));
  const elsewhere = all.some((page) => !page.subjectId);
  const scopes = [
    { id: "all", label: tx("全部"), color: "" },
    ...(elsewhere ? [{ id: "none", label: tx("空间以外"), color: "" }] : []),
    ...usedSpaces.map((subject) => ({ id: subject.id, label: subject.name, color: subject.color })),
  ];
  // 筛的那一类删空了就回到全部
  const active = scopes.some((item) => item.id === scope) ? scope : "all";
  const word = query.trim().toLowerCase();
  const shown = all.filter((page) => (active === "all" || (page.subjectId ?? "none") === active)
    && (!word || `${page.title}\n${page.excerpt}`.toLowerCase().includes(word)));

  const attempt = async (title: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      const problem = toApiError(error);
      onNotify({ tone: "error", title, description: errorText(problem, t, lang) });
    }
    await refresh();
  };
  const exportAs = (page: PageSummary, kind: PageExportKind) => {
    setMenuId(null);
    void attempt(tx("没能导出"), async () => exportPage(await pagesApi.get(page.id), kind));
  };

  return (
    <section className={library.page} aria-labelledby="pages-title">
      {!sidebarOpen && (
        <button className={library.floatingToggle} onClick={onOpenSidebar} aria-label={tx("展开侧栏")} title={tx("展开侧栏")}>
          <PanelLeftOpen size={16} />
        </button>
      )}
      <div className={library.layoutRow}>
        <div className={library.container}>
          <header className={library.header}>
            <div className={library.titleGroup}>
              <h1 id="pages-title" className={library.title}>{t("materials.libraryTitle")}</h1>
              {tabs}
            </div>
            {all.length > 0 && (
              <div className={library.searchBox} role="search">
                <Search size={13} aria-hidden />
                <input aria-label={tx("搜索页面")} placeholder={tx("搜索页面")} value={query} onChange={(event) => setQuery(event.target.value)} />
                {query && (
                  <button type="button" className={library.clearSearchBtn} onClick={() => setQuery("")} aria-label={t("materials.clearSearch")}>
                    <X size={12} />
                  </button>
                )}
              </div>
            )}
          </header>

          {scopes.length > 2 && (
            <div className={library.filters}>
              <div className={library.categoryRow} role="group" aria-label={tx("按学习空间筛选")}>
                {scopes.map((option) => (
                  <button key={option.id} type="button" aria-pressed={active === option.id}
                    className={cx(library.categoryPill, active === option.id && library.categoryPillActive)} onClick={() => setScope(option.id)}>
                    {option.color && <span className={library.scopeDot} style={{ background: option.color }} aria-hidden />}
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {failure ? (
            <div className={library.errorBanner} role="alert">
              <span>{errorText(failure, t, lang)}</span>
              <button type="button" onClick={() => void refresh()}>{t("common.retry")}</button>
            </div>
          ) : pages === null ? null : all.length === 0 ? (
            <div className={library.emptyCard}>
              <h2>{tx("还没有页面")}</h2>
              <p>{tx("想要一份能反复看的提纲、计划或清单，在对话里说一声，AI 就会写成页面，也会收在这里。")}</p>
            </div>
          ) : shown.length === 0 ? (
            <p className={library.statusText}>{tx("没有找到这样的页面")}</p>
          ) : (
            <div className={styles.grid}>
              {shown.map((page) => {
                const space = page.subjectId ? spaces.get(page.subjectId) : null;
                return (
                  <article key={page.id} className={cx(library.gridCard, styles.card, menuId === page.id && library.cardMenuOpen)}>
                    <div className={library.gridCardTop}>
                      <FileText size={15} className={styles.icon} aria-hidden />
                      {renamingId === page.id ? (
                        <FolderNameInput initial={page.title} ariaLabel={tx("页面名称")} onCancel={() => setRenamingId(null)}
                          onSubmit={(title) => {
                            setRenamingId(null);
                            void attempt(tx("没能改名"), () => pagesApi.rename(page.id, title));
                          }} />
                      ) : <span className={cx(library.gridCardTitle, styles.title)} title={page.title}>{page.title}</span>}
                      <button type="button" className={library.cardMoreBtn} data-page-menu aria-haspopup="menu" aria-expanded={menuId === page.id}
                        aria-label={t("materials.moreActions", { title: page.title })} onClick={() => setMenuId(menuId === page.id ? null : page.id)}>
                        <MoreHorizontal size={14} />
                      </button>
                    </div>
                    <button type="button" className={styles.preview} onClick={() => openPage(page.id)}
                      aria-label={tx("打开页面《{title}》", { title: page.title })}>
                      <PageExcerpt text={page.excerpt} />
                    </button>
                    <div className={library.gridCardFoot}>
                      {space ? <span className={library.scopeBadge}>{space.name}</span> : <span />}
                      <span>{formatRelativeTime(page.updatedAt, lang)}</span>
                    </div>
                    {menuId === page.id && (
                      <div ref={menu} className={library.docMenu} role="menu">
                        <button type="button" role="menuitem" onClick={() => { setMenuId(null); setRenamingId(page.id); }}>{tx("改名")}</button>
                        {([["pdf", "PDF"], ["docx", "Word"], ["md", "Markdown"]] as const).map(([kind, name]) => (
                          <button key={kind} type="button" role="menuitem" disabled={busy} onClick={() => exportAs(page, kind)}>
                            {tx("导出 {name}", { name })}
                          </button>
                        ))}
                        <button type="button" role="menuitem" className={library.dangerItem} onClick={() => {
                          if (!confirming) { setConfirming(true); return; }
                          setMenuId(null);
                          void attempt(tx("没能删除"), () => pagesApi.remove(page.id));
                        }}>{confirming ? t("materials.confirmDelete") : tx("删除页面")}</button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {paper}
    </section>
  );
}
