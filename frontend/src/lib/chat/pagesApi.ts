/** 页面的接口；字段（snake_case）只在这里出现。 */
import { ApiError } from "@/lib/api/errors";
import { authHeader, readDetail, request, statusToKind } from "@/lib/api/http-client";
import { API_BASE_URL } from "@/lib/config";
import { saveBlob } from "./api";
import type { Page, PageSummary, PageVersion } from "./pages";

/* eslint-disable @typescript-eslint/no-explicit-any -- wire payloads are mapped field by field below */
type Wire = any;

function mapSummary(data: Wire): PageSummary {
  return {
    id: String(data.id), title: String(data.title ?? ""), excerpt: String(data.excerpt ?? ""),
    subjectId: data.subject_id ?? null, conversationId: data.conversation_id ?? null,
    createdAt: String(data.created_at ?? ""), updatedAt: String(data.updated_at ?? ""),
  };
}

function mapPage(data: Wire): Page {
  const { excerpt: _excerpt, ...rest } = mapSummary(data);
  void _excerpt;
  return {
    ...rest, content: String(data.content ?? ""), seq: Number(data.seq), currentSeq: Number(data.current_seq),
    versions: (Array.isArray(data.versions) ? data.versions : []).map((item: Wire): PageVersion => ({
      seq: Number(item.seq), note: String(item.note ?? ""), messageId: item.message_id ?? null, createdAt: String(item.created_at ?? ""),
    })),
  };
}

const root = API_BASE_URL;
const path = (id: string) => `/api/pages/${encodeURIComponent(id)}`;
const post = (body?: unknown) => ({ method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const pagesApi = {
  async list(): Promise<PageSummary[]> {
    return (await request<Wire[]>(root, "/api/pages", { cache: "no-store" })).map(mapSummary);
  },
  /** 不给 seq 就是现在用的那一版 */
  async get(id: string, seq?: number): Promise<Page> {
    return mapPage(await request<Wire>(root, `${path(id)}${seq === undefined ? "" : `?seq=${seq}`}`, { cache: "no-store" }));
  },
  async rename(id: string, title: string): Promise<Page> {
    return mapPage(await request<Wire>(root, path(id), { method: "PATCH", body: JSON.stringify({ title }) }));
  },
  async useVersion(id: string, seq: number): Promise<Page> {
    return mapPage(await request<Wire>(root, `${path(id)}/version`, post({ seq })));
  },
  /** 在这一页上说话用哪段对话；原来那段已经删了就接到学习空间，或新开一段 */
  async conversation(id: string): Promise<string> {
    return String((await request<Wire>(root, `${path(id)}/conversation`, post())).conversation_id);
  },
  async remove(id: string): Promise<void> {
    await request<void>(root, path(id), { method: "DELETE" });
  },
  async download(page: Pick<Page, "id" | "title">, kind: "docx" | "md", seq?: number): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`${root}${path(page.id)}/export/${kind}${seq === undefined ? "" : `?seq=${seq}`}`, { headers: authHeader() });
    } catch {
      throw new ApiError("network", "无法连接到后端服务，文件没有导出。");
    }
    if (!response.ok) throw new ApiError(statusToKind(response.status), await readDetail(response) ?? `导出失败（HTTP ${response.status}）`, response.status);
    saveBlob(await response.blob(), `${page.title.replace(/[\\/:*?"<>|]/g, " ").trim() || "页面"}.${kind}`);
  },
};
