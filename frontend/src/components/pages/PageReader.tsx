"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, CircleAlert, Download, FileText, History, PanelLeftOpen, X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import type { ChatController } from "@/hooks/useChat";
import { useDismissablePanel } from "@/hooks/useDismissablePanel";
import { ApiError, toApiError } from "@/lib/api/errors";
import { parseFileMarkers } from "@/lib/chat/attachments";
import { modelSetupIssue } from "@/lib/chat/modelIssue";
import { blockText, changedBlocks, pageBlocks } from "@/lib/chat/pageChanges";
import { PAGE_CHANGED_EVENT, PAGE_TOOL_RUNNING, PAGE_TOOLS, type Page } from "@/lib/chat/pages";
import { pagesApi } from "@/lib/chat/pagesApi";
import type { ChatMessage } from "@/lib/chat/types";
import { isHiddenSystemMessage } from "@/lib/chat/wakeEvents";
import { cx } from "@/lib/cx";
import { errorText } from "@/lib/i18n/errors";
import { formatRelativeTime } from "@/lib/labels";
import { Composer } from "../chat/Composer";
import { Markdown } from "../chat/Markdown";
import { WorkingIndicator } from "../chat/WorkingIndicator";
import { PageMenu } from "./PageMenu";
import { PageArticle, usePageExport, type PageExportKind } from "./usePageExport";
import styles from "./PageReader.module.css";

export const PAGE_COMPOSER_ID = "page-chat-input";
const EXPORTS: Array<[PageExportKind, string]> = [["pdf", "PDF"], ["docx", "Word"], ["md", "Markdown"]];
const NO_IDS: ReadonlySet<string> = new Set();

/** 收起时只露一行：去掉 Markdown 记号 */
export function oneLine(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/gm, "").replace(/[*`~]|__/g, "").replace(/\s+/g, " ").trim();
}

/** 把页面单独打开来读，下面可以接着说要改什么 */
export function PageReader({ id, chat, sidebarOpen, onOpenSidebar, onClose, onNotify, onOpenModels, onOpenConversation }: {
  id: string;
  chat: ChatController;
  sidebarOpen: boolean;
  onOpenSidebar: () => void;
  onClose: () => void;
  onNotify: (toast: { tone: "info" | "error"; title: string; description?: string }) => void;
  onOpenModels: () => void;
  /** 回到这页所在的完整对话 */
  onOpenConversation: (conversationId: string, subjectId: string | null) => void;
}) {
  const { lang, t, tx } = useI18n();
  const [page, setPage] = useState<Page | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState(false);
  const [switching, setSwitching] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const current = useRef<Page | null>(null);
  /** 换内容之前那一版的各块文字；有它才亮出变化 */
  const before = useRef<string[] | null>(null);
  const request = useRef(0);
  const { busy: exporting, exportPage, paper } = usePageExport(onNotify);
  useDismissablePanel(true, panel, onClose);

  const show = useCallback((next: Page, mark: boolean) => {
    const article = body.current?.querySelector("article > div");
    before.current = mark && article && current.current && current.current.content !== next.content
      ? pageBlocks(article).map(blockText) : null;
    current.current = next;
    setPage(next);
    setFailure(null);
  }, []);
  const load = useCallback(async (options: { seq?: number; mark?: boolean } = {}) => {
    const turn = ++request.current;
    try {
      const next = await pagesApi.get(id, options.seq);
      if (turn === request.current) show(next, options.mark ?? false);
    } catch (error) {
      if (turn !== request.current) return;
      const problem = toApiError(error);
      // 刷新失败不打断正在读的内容；页面真的没了才说
      if (!current.current || problem.kind === "not_found") setFailure(problem);
    }
  }, [id, show]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ id: string }>).detail?.id === id) void load({ mark: true });
    };
    window.addEventListener(PAGE_CHANGED_EVENT, changed);
    return () => window.removeEventListener(PAGE_CHANGED_EVENT, changed);
  }, [id, load]);

  useLayoutEffect(() => {
    const old = before.current;
    before.current = null;
    const article = body.current?.querySelector("article > div");
    if (!old || !article) return;
    const changed = changedBlocks(old, pageBlocks(article));
    for (const block of changed) {
      block.animate?.([
        // 底色比文字宽出一圈，不贴着字
        { backgroundColor: "var(--accent-soft-strong)", boxShadow: "0 0 0 4px var(--accent-soft-strong)" },
        { backgroundColor: "transparent", boxShadow: "0 0 0 4px transparent" },
      ],
        { duration: 2400, easing: "ease-in" });
    }
    const box = scroller.current?.getBoundingClientRect();
    const first = changed[0]?.getBoundingClientRect();
    if (box && first && (first.top < box.top || first.bottom > box.bottom)) {
      changed[0].scrollIntoView({ block: "center", behavior: document.documentElement.dataset.motion === "reduced"
        || window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }
  }, [page?.content]);

  // 打开就能用键盘翻页，不先抢去输入框
  const ready = Boolean(page);
  useEffect(() => { if (ready) scroller.current?.focus({ preventScroll: true }); }, [ready]);

  // ---------------------------------------------------------------- 接着聊
  const conversationId = page?.conversationId ?? null;
  const draftKey = conversationId ?? `page:${id}`;
  const thread = chat.messagesFor(conversationId);
  const { loadConversation } = chat;
  const loaded = Boolean(thread);
  useEffect(() => {
    if (conversationId && !loaded) void loadConversation(conversationId);
  }, [conversationId, loadConversation, loaded]);
  const phase = chat.streamFor(conversationId)?.phase ?? null;
  const reply = useMemo(() => [...(thread?.messages ?? [])].reverse()
    .find((message) => message.role === "assistant" && message.kind === "text" && !isHiddenSystemMessage(message, NO_IDS)) ?? null,
  [thread?.messages]);
  // 打开之前的旧回复，和这一页无关就不显示
  const baseline = useRef<{ conversationId: string; replyId: string | null } | null>(null);
  if (conversationId && thread && !thread.loading && baseline.current?.conversationId !== conversationId) {
    baseline.current = { conversationId, replyId: reply?.id ?? null };
  }
  const about = reply?.pages?.find((item) => item.id === id);
  const shown = reply && (reply.status === "streaming" || about
    || (baseline.current?.conversationId === conversationId && baseline.current.replyId !== reply.id)) ? reply : null;
  const working = (phase !== null && phase !== "analyzing") || shown?.status === "streaming";

  // 回复结束后对一次：停止、失败时服务端可能撤掉了写到一半的版本
  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && !working) void load({ mark: true });
    wasWorking.current = working;
  }, [load, working]);

  const ensureConversation = useCallback(() => pagesApi.conversation(id), [id]);
  const send = async (withQuote: boolean) => {
    const text = chat.draftFor(draftKey).trim();
    if (!text || sending) return;
    setSending(true);
    setExpanded(false);
    try {
      let target = conversationId;
      if (!target) {
        target = await ensureConversation();
        chat.setDraftFor(target, text);
        chat.setDraftFor(draftKey, "");
        await loadConversation(target);
        baseline.current = { conversationId: target, replyId: null };
        const owner = target;
        setPage((value) => value && { ...value, conversationId: owner });
      }
      // 正看着旧的一版时说话，改的是现在用的那一版
      if (page && page.seq !== page.currentSeq) void load();
      setSending(false);
      await chat.sendTo(target, text, false, null, withQuote ? chat.quoteFor(target) : "", id);
    } catch (error) {
      onNotify({ tone: "error", title: tx("没有发出去"), description: errorText(toApiError(error), t, lang) });
    } finally {
      setSending(false);
    }
  };

  const switchTo = async (seq: number) => {
    setSwitching(true);
    ++request.current;
    try {
      show(await pagesApi.useVersion(id, seq), true);
    } catch (error) {
      onNotify({ tone: "error", title: tx("没能换到这一版"), description: errorText(toApiError(error), t, lang) });
    } finally {
      setSwitching(false);
    }
  };

  // 刚才这条回复改出来的版本：可以整条撤销，撤销后还能恢复
  const own = shown && page ? page.versions.filter((item) => item.messageId === shown.id).map((item) => item.seq) : [];
  const previous = own.length > 0 ? page?.versions.find((item) => item.seq < Math.min(...own)) : undefined;
  const latest = Math.max(...own);
  const canUndo = Boolean(previous) && page?.currentSeq === latest;
  const canRedo = Boolean(previous) && page?.currentSeq === previous?.seq;
  const old = page && page.seq !== page.currentSeq;
  const sendFailure = conversationId && chat.sendFailure?.conversationId === conversationId ? chat.sendFailure : null;
  const versionName = (seq: number) => tx("第 {count} 版", { count: seq });

  return (
    <section ref={panel} className={styles.reader} aria-label={page?.title ?? tx("页面")}>
      <header className={styles.bar}>
        {!sidebarOpen && (
          <button type="button" className={styles.tool} onClick={onOpenSidebar} aria-label={t("sidebar.expand")} title={t("sidebar.expand")}>
            <PanelLeftOpen size={16} aria-hidden />
          </button>
        )}
        <span className={styles.name}>
          <FileText size={14} aria-hidden />
          <span>{page?.title}</span>
        </span>
        {page && !failure && (
          <>
            {page.versions.length > 1 && (
              <PageMenu label={tx("以前的版本")} icon={<History size={15} aria-hidden />} disabled={switching}>
                {(close) => page.versions.map((item) => (
                  <button key={item.seq} type="button" role="menuitemradio" aria-checked={item.seq === page.seq}
                    onClick={() => { close(); void load({ seq: item.seq }); }}>
                    <span className={styles.versionHead}>
                      <span>{versionName(item.seq)}</span>
                      <span className={styles.muted}>
                        {item.seq === page.currentSeq ? tx("现在用的") : formatRelativeTime(item.createdAt, lang)}
                      </span>
                      {item.seq === page.seq && <Check size={13} aria-hidden />}
                    </span>
                    <span className={styles.versionNote}>{item.note || tx("最早的一版")}</span>
                  </button>
                ))}
              </PageMenu>
            )}
            <PageMenu label={tx("导出")} icon={<Download size={15} aria-hidden />} disabled={exporting}
              text={exporting ? tx("正在导出…") : undefined}>
              {(close) => EXPORTS.map(([kind, name]) => (
                <button key={kind} type="button" role="menuitem" onClick={() => { close(); void exportPage(page, kind); }}>{name}</button>
              ))}
            </PageMenu>
          </>
        )}
        <button type="button" className={styles.tool} onClick={onClose} aria-label={tx("关闭页面")} title={tx("关闭页面")}>
          <X size={16} aria-hidden />
        </button>
      </header>

      {failure || !page ? (
        <div className={styles.empty} role={failure ? "alert" : "status"}>
          {failure ? (
            <>
              <p>{failure.kind === "not_found" ? tx("这一页已经不在了。") : errorText(failure, t, lang)}</p>
              {failure.kind === "not_found"
                ? <button type="button" onClick={onClose}>{tx("关闭页面")}</button>
                : <button type="button" onClick={() => void load()}>{t("common.retry")}</button>}
            </>
          ) : <p className={styles.waiting}>{tx("正在打开…")}</p>}
        </div>
      ) : (
        <>
          {old && (
            <div className={styles.oldVersion} role="status">
              <span>{tx("正在看以前的版本：{name}", { name: versionName(page.seq) })}</span>
              <button type="button" disabled={working || switching} onClick={() => void switchTo(page.seq)}>{tx("换成这一版")}</button>
              <button type="button" onClick={() => void load()}>{tx("回到现在的")}</button>
            </div>
          )}
          <div ref={scroller} className={styles.scroller} tabIndex={-1}>
            <div ref={body} className={styles.body}>
              <PageArticle title={page.title} content={page.content} />
            </div>
          </div>
          <div className={styles.dock}>
            <LatestReply
              reply={shown}
              question={shown ? thread?.messages.find((item) => item.id === shown.replyTo) ?? null : null}
              working={working}
              expanded={expanded}
              onToggle={() => setExpanded((value) => !value)}
              sendError={sendFailure && errorText(sendFailure.error, t, lang)}
              needsModel={modelSetupIssue(sendFailure?.error.message ?? shown?.error)}
              onOpenModels={onOpenModels}
              onDismissError={chat.dismissSendFailure}
              onRetry={() => {
                if (sendFailure) void send(true);
                else if (conversationId) void chat.regenerate(conversationId);
              }}
              onDecide={(approvalId, allow) => void chat.decideTool(approvalId, allow)}
              onOpenConversation={conversationId ? () => onOpenConversation(conversationId, page.subjectId) : undefined}
              changes={canUndo && about ? about.changes : 0}
              undo={canUndo ? "undo" : canRedo ? "redo" : null}
              onUndo={() => void switchTo(canUndo ? previous!.seq : latest)}
              undoDisabled={working || switching}
            />
            <Composer
              inputId={PAGE_COMPOSER_ID}
              conversationId={conversationId}
              messages={thread?.messages}
              generalChat
              compact
              subjectId={page.subjectId}
              placeholder={tx("说说要改哪里，也可以直接问")}
              value={chat.draftFor(draftKey)}
              onChange={(value) => chat.setDraftFor(draftKey, value)}
              quote={chat.quoteFor(draftKey)}
              onQuote={(text) => chat.setQuoteFor(draftKey, text)}
              onClearQuote={() => chat.clearQuote(draftKey)}
              onSend={(source) => void send(source === "manual")}
              onStop={() => conversationId && void chat.stop(conversationId)}
              onRevise={() => (conversationId ? chat.reviseTo(conversationId, chat.draftFor(conversationId), null, id) : undefined)}
              phase={phase}
              busy={sending}
              autoFocusKey={id}
              ensureConversation={conversationId ? undefined : ensureConversation}
              modelKey={conversationId ? chat.modelKeyFor(conversationId) : null}
              onModelKeyChange={conversationId ? (key) => chat.setConversationModel(conversationId, key) : undefined}
              mode={null}
            />
          </div>
        </>
      )}
      {paper}
    </section>
  );
}

/** 输入框上面那一行：在忙什么、刚才回了什么、改了几处；点开看完整的一问一答 */
function LatestReply({ reply, question, working, expanded, onToggle, sendError, needsModel, onOpenModels, onDismissError, onRetry,
  onDecide, onOpenConversation, changes, undo, onUndo, undoDisabled }: {
  reply: ChatMessage | null;
  question: ChatMessage | null;
  working: boolean;
  expanded: boolean;
  onToggle: () => void;
  sendError: string | null;
  needsModel: boolean;
  onOpenModels: () => void;
  onDismissError: () => void;
  onRetry: () => void;
  onDecide: (approvalId: string, allow: boolean) => void;
  onOpenConversation?: () => void;
  changes: number;
  undo: "undo" | "redo" | null;
  onUndo: () => void;
  undoDisabled: boolean;
}) {
  const { t, tx } = useI18n();
  const error = sendError ? `${t("chat.sendFailed")}${sendError}`
    : !working && reply?.status === "failed" ? reply.error || t("toast.generateFailed") : "";
  if (!reply && !working && !error) return null;
  const running = reply?.writingTool ?? reply?.toolCalls.find((call) => !call.output && PAGE_TOOLS.has(call.name))?.name;
  const line = reply ? oneLine(reply.content) : "";
  const approval = reply?.pendingApproval;
  const readable = Boolean(line) && !error && !approval;
  return (
    <div className={styles.latest} data-keep-panel>
      {expanded && readable && (
        <div className={styles.exchange}>
          {question && <p className={styles.question}>{parseFileMarkers(question.content).body}</p>}
          <Markdown text={reply!.content} live={working} sources={reply!.sources} />
          {onOpenConversation && <button type="button" className={styles.link} onClick={onOpenConversation}>{tx("查看完整对话")}</button>}
        </div>
      )}
      <div className={cx(styles.line, error && styles.lineError)} role={error ? "alert" : "status"}>
        {error ? (
          <>
            <CircleAlert size={14} aria-hidden />
            <span className={styles.text}>{error}</span>
            {needsModel && <button type="button" onClick={onOpenModels}>{t("chat.goSettings")}</button>}
            <button type="button" onClick={onRetry}>{t("common.retry")}</button>
            {sendError && <button type="button" className={styles.icon} onClick={onDismissError} aria-label={t("chat.dismissNotice")}><X size={13} aria-hidden /></button>}
          </>
        ) : approval ? (
          <>
            <span className={styles.text}>{t("messages.allowTool", { name: approval.name })}</span>
            <button type="button" onClick={() => onDecide(approval.id, false)}>{t("messages.deny")}</button>
            <button type="button" onClick={() => onDecide(approval.id, true)}>{t("messages.allow")}</button>
          </>
        ) : (
          <>
            {working && (running || !line) ? (
              <WorkingIndicator label={running && PAGE_TOOL_RUNNING[running] ? tx(PAGE_TOOL_RUNNING[running]) : t("messages.thinking")} />
            ) : (
              <button type="button" className={styles.preview} aria-expanded={expanded} onClick={onToggle} disabled={!line}
                title={expanded ? undefined : tx("展开回复")}>
                <span className={styles.text}>{expanded ? tx("收起") : line || tx("已停止")}</span>
                {line && <ChevronDown size={14} aria-hidden className={cx(styles.chevron, !expanded && styles.up)} />}
              </button>
            )}
            {undo && (
              <span className={styles.undo}>
                <span className={styles.muted}>{undo === "redo" ? tx("已撤销") : changes > 0 ? tx("改了 {count} 处", { count: changes }) : tx("改好了")}</span>
                <button type="button" disabled={undoDisabled} onClick={onUndo}>{undo === "undo" ? tx("撤销") : tx("恢复")}</button>
              </span>
            )}
          </>
        )}
      </div>
    </div>
  );
}
