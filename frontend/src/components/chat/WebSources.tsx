"use client";

import { useId, useState } from "react";
import { ChevronDown, Globe } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import type { ToolCallView } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { WEB_SEARCH_TOOL, hostOf, parseWebSearch, safeHttpUrl } from "./WebSearchCard";
import styles from "./WebSources.module.css";

export const WEB_FETCH_TOOL = "web_fetch";
const MAX_SEARCH_RESULTS = 5;

interface WebSource {
  url: string;
  title: string;
}

function readPage(output: string): WebSource | null {
  try {
    const data = JSON.parse(output) as { url?: unknown; title?: unknown; text?: unknown; error?: unknown } | null;
    const url = safeHttpUrl(data?.url);
    if (!data || !url || data.error || !data.text) return null;
    return { url, title: typeof data.title === "string" ? data.title.trim() : "" };
  } catch {
    return null;
  }
}

/** 真正读过原文的网页；一篇都没读时，才列搜索结果的前几条 */
export function webSourcesOf(calls: ToolCallView[]): WebSource[] {
  const found = calls.filter((call) => call.name === WEB_SEARCH_TOOL)
    .flatMap((call) => parseWebSearch(call.output)?.results ?? []);
  const titles = new Map(found.map((item) => [item.url, item.title]));
  const pages = calls.filter((call) => call.name === WEB_FETCH_TOOL).flatMap((call) => readPage(call.output) ?? []);
  const list = pages.length > 0 ? pages : found.slice(0, MAX_SEARCH_RESULTS);
  return [...new Map(list.map(({ url, title }) => [url, { url, title: title || titles.get(url) || hostOf(url) }])).values()];
}

/** 助理回复下面的一行：参考了哪些网页，点开才列出来 */
export function WebSources({ calls }: { calls: ToolCallView[] }) {
  const { tx } = useI18n();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const sources = webSourcesOf(calls);
  if (sources.length === 0) return null;
  return (
    <div className={styles.sources}>
      <button type="button" className={styles.toggle} onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={open ? listId : undefined}>
        <Globe size={12} aria-hidden />
        <span>{tx("参考了 {count} 个网页", { count: sources.length })}</span>
        <ChevronDown size={12} className={cx(styles.chevron, open && styles.turned)} aria-hidden />
      </button>
      {open && (
        <ul id={listId} className={styles.list}>
          {sources.map((source) => (
            <li key={source.url}>
              <a href={source.url} target="_blank" rel="noreferrer noopener" title={source.url}>
                <span className={styles.title}>{source.title}</span>
                <span className={styles.host}>{hostOf(source.url)}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
