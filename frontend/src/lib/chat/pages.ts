/** 页面：AI 写的、能反复打开看的内容。请求在 ./pagesApi.ts。 */

/* eslint-disable @typescript-eslint/no-explicit-any -- wire payloads are mapped field by field below */
type Wire = any;

/** 一条回复里生成或改过的页面 */
export interface PageRef {
  id: string;
  title: string;
  action: "created" | "edited";
  /** 这条回复一共改了几处 */
  changes: number;
  /** 开头的一段，卡片上露出来的部分 */
  excerpt: string;
}

export interface PageVersion {
  seq: number;
  /** 这一版改了什么；第一版没有 */
  note: string;
  messageId: string | null;
  createdAt: string;
}

export interface PageSummary {
  id: string;
  title: string;
  excerpt: string;
  subjectId: string | null;
  conversationId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Page extends Omit<PageSummary, "excerpt"> {
  content: string;
  /** 读到的是哪一版 */
  seq: number;
  /** 现在用的是哪一版 */
  currentSeq: number;
  /** 新的在前 */
  versions: PageVersion[];
}

/** 打开一页；detail 是 { id } */
export const OPEN_PAGE_EVENT = "knowgap:open-page";
/** 某一页刚被 AI 写过；detail 是 { id } */
export const PAGE_CHANGED_EVENT = "knowgap:page-changed";
export const PAGE_TOOL_RUNNING: Record<string, string> = {
  create_page: "正在写页面", edit_page: "正在改页面", read_page: "正在看页面",
};
export const PAGE_TOOLS: ReadonlySet<string> = new Set(Object.keys(PAGE_TOOL_RUNNING));

export function openPage(id: string) {
  window.dispatchEvent(new CustomEvent(OPEN_PAGE_EVENT, { detail: { id } }));
}

export function mapPageRef(data: Wire): PageRef {
  return {
    id: String(data.id), title: String(data.title ?? ""), action: data.action === "edited" ? "edited" : "created",
    changes: Number(data.changes ?? 0), excerpt: String(data.excerpt ?? ""),
  };
}
