"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown, BookOpenCheck, Brain, CheckCircle2, ChevronDown, ChevronRight, ChevronUp,
  Circle, CircleAlert, CircleDashed, CircleStop, Dumbbell, FileDown, FileText, Pin, PinOff,
  RotateCcw, Sparkles,
} from "lucide-react";
import type { StreamPhase } from "@/hooks/useChat";
import { toApiError } from "@/lib/api/errors";
import { chatApi } from "@/lib/chat/api";
import { materialToFile, parseFileMarkers } from "@/lib/chat/attachments";
import { splitLeadingQuote } from "@/lib/chat/quote";
import { createMaterialClient } from "@/lib/api/material-client";
import { useFileRecognition } from "@/lib/materials/recognition";
import type { ChatMessage, ContextSummary, CustomSkill, ExecutionStatus, LearnerMemory, MemoryWriteItem, SkillWriteItem, StudySuggestion } from "@/lib/chat/types";
import { clearMemoryWrites, readMemoryWrites, rememberRevokedMemoryWrite, storeMemoryWrites, withoutRevokedMemoryWrites } from "@/lib/chat/memoryWrites";
import { isHiddenSystemMessage } from "@/lib/chat/wakeEvents";
import { cx } from "@/lib/cx";
import { useI18n } from "@/components/LanguageProvider";
import { localeOf, type Language, type MessageKey } from "@/lib/i18n";
import { usePacedBubbles } from "@/hooks/usePacedBubbles";
import { useSmoothText } from "@/hooks/useSmoothText";
import { fastForwardWidgets } from "@/lib/chat/smoothWidgets";
import type { Problem, SourceReference } from "@/lib/types";
import { CopyButton, Markdown, toCitationOpenRequest, type OpenCitation } from "./Markdown";
import previewStyles from "../MaterialPreviewPanel.module.css";
import { FileCard, openFileLibrary, recalledFile, rememberFile, scaleOf } from "./FileCard";
import { SELECTABLE_ATTR, SelectionToolbar } from "./SelectionToolbar";
import { GeneratedFiles } from "./GeneratedFiles";
import { PageCards } from "../pages/PageCards";
import { PAGE_TOOL_RUNNING, PAGE_TOOLS } from "@/lib/chat/pages";
import { ReasoningBlock } from "./ReasoningBlock";
import { TaskList } from "./TaskList";
import { WorkingIndicator } from "./WorkingIndicator";
import { ThreadProposals } from "./ThreadProposals";
import { VisionMarkedText } from "./widgets/ImageMarker";
import type { PlanChange } from "@/lib/chat/plan";
import { AGENDA_TOOLS } from "./AgendaToolCard";
import { ScheduleToolCard } from "../schedules/ScheduleToolCard";
import { SCHEDULE_TOOLS } from "@/lib/chat/schedules";
import { WEB_SEARCH_TOOL } from "./WebSearchCard";
import { WEB_FETCH_TOOL, WebSources } from "./WebSources";
import { CHEATSHEET_TOOL, RUN_CODE_TOOL, ToolResultWidget, hasToolResultWidget, isToolResultWidgetType } from "./ToolResultCards";
import { ReviewProposalCard } from "./ReviewProposalCard";
import { RouteDraftCard } from "./RouteDraftCard";
import { StudySuggestionsCard } from "./StudySuggestionsCard";
import { hasVisionMarker } from "./widgets/visionData";
import { MessageNav } from "./MessageNav";
import { navTurns } from "@/lib/chat/messageNav";
import { MEMORY_CHANGED_EVENT, MemoriesByIdContext } from "./widgets/memoryContext";
import { WidgetScopeContext } from "./widgets/widgetEvents";
import bubbleStyles from "./Bubbles.module.css";
import styles from "./MessageList.module.css";
import { scrollBehavior } from "@/lib/motion";

const ASSESSMENT: Record<string, { labelKey: MessageKey; tone: string }> = {
  correct: { labelKey: "messages.assessment.correct", tone: styles.good },
  incorrect: { labelKey: "messages.assessment.incorrect", tone: styles.warn },
  uncertain: { labelKey: "messages.assessment.uncertain", tone: styles.muted },
};

const TOOL_LABELS: Record<string, string> = {
  read: "读取工作区文件",
  write: "写入工作区文件",
  edit: "修改工作区文件",
  bash: "执行终端命令",
  [RUN_CODE_TOOL]: "运行代码",
  [CHEATSHEET_TOOL]: "生成一页纸",
  session_search: "检索历史会话",
  web_search: "联网搜索",
  web_fetch: "阅读网页",
  memory: "更新长期笔记",
  space_memory: "整理 Memory.md",
  agenda_list: "查看日程",
  agenda_add: "写入日程",
  agenda_update: "调整日程",
  create_document: "生成文件",
  edit_document: "修改文件",
  read_document: "读取文件",
  learning_overview: "查看学情",
  suggest_study: "整理学习建议",
  skill_manage: "更新做法",
  load_skill: "查看做法",
};

const ASSISTANT_HIDDEN_TOOLS = new Set(["learning_overview", "suggest_study"]);
/** 助理像聊天：搜索过程不展开成卡片，参考过的网页收在回复下面 */
const ASSISTANT_WEB_TOOLS = new Set([WEB_SEARCH_TOOL, WEB_FETCH_TOOL]);

function onlyInferredChanges(changes: ChatMessage["memoryChanges"]): boolean {
  return changes.length > 0 && changes.every((change) =>
    change.memory.evidence.length > 0 && change.memory.evidence.every((item) => item.source === "inferred"));
}

function WriteNote({ label, title, icon, notice, action, children }: {
  label: ReactNode;
  title: string;
  icon: ReactNode;
  notice: string | null;
  /** 不用展开就能点的操作 */
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.memoryWrite}>
      <div className={styles.memoryWriteHead}>
        <button
          type="button"
          className={cx(styles.note, styles.memoryWriteToggle)}
          aria-expanded={open}
          aria-label={title}
          title={title}
          onClick={() => setOpen((value) => !value)}
        >
          {icon}
          <span className={styles.memoryWriteLabel}>{label}</span>
          {open ? <ChevronUp size={11} aria-hidden /> : <ChevronDown size={11} aria-hidden />}
        </button>
        {action}
      </div>
      {open && <ul className={styles.memoryWriteList}>{children}</ul>}
      {notice && <p className={styles.memoryWriteNotice} role="status">{notice}</p>}
    </div>
  );
}

const MEMORY_WRITE_LAYERS = {
  USER: "messages.memoryWriteUser", MEMORY: "messages.memoryWriteMemory", SPACE: "messages.memoryWriteSpace",
} as const;

/** 一行提示里的正文：省掉「[关于我]」这类画像分类，展开后仍能看到 */
function memoryWriteText(item: MemoryWriteItem): string {
  const text = item.action === "remove" ? item.oldText ?? "" : item.content;
  return item.layer === "USER" ? text.replace(/^\[[^\]]+\]\s*/, "") : text;
}

/** 回复下方的记忆写入提示：记住了什么，以及撤销 */
function MemoryWriteNote({ conversationId, messageId, items }: {
  conversationId: string;
  messageId: string;
  items?: MemoryWriteItem[];
}) {
  const { t } = useI18n();
  const [writes, setWrites] = useState<MemoryWriteItem[]>(items ?? []);
  const [working, setWorking] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (items !== undefined) {
      const visible = withoutRevokedMemoryWrites(conversationId, messageId, items);
      setWrites(visible);
      storeMemoryWrites(conversationId, messageId, visible);
      return;
    }
    const cached = withoutRevokedMemoryWrites(conversationId, messageId, readMemoryWrites(conversationId, messageId));
    if (cached.length) setWrites(cached);
  }, [conversationId, items, messageId]);

  if (!writes.length) {
    return notice ? <p className={cx(styles.memoryWrite, styles.memoryWriteNotice)} role="status">{notice}</p> : null;
  }

  const revoke = async (item: MemoryWriteItem) => {
    if (working) return;
    const noteId = item.id;
    setWorking(noteId);
    setNotice(null);
    try {
      if (item.subjectId) await chatApi.revokeSpaceMemoryNote(item.subjectId, noteId);
      else await chatApi.deleteAgentMemory(noteId);
      window.dispatchEvent(new Event(MEMORY_CHANGED_EVENT));
      rememberRevokedMemoryWrite(conversationId, messageId, noteId);
      const next = writes.filter((write) => write.id !== noteId);
      setWrites(next);
      if (next.length) storeMemoryWrites(conversationId, messageId, next);
      else clearMemoryWrites(conversationId, messageId);
      setNotice(t("messages.memoryWriteRevoked"));
    } catch (error) {
      setNotice(t("messages.memoryWriteRevokeFailed", { detail: toApiError(error).message }));
    } finally {
      setWorking(null);
    }
  };

  const single = writes.length === 1 ? writes[0] : null;
  const undo = (item: MemoryWriteItem) => (
    <button
      type="button"
      className={styles.memoryWriteRevoke}
      disabled={working !== null}
      aria-label={`${t("messages.memoryWriteRevoke")}：${memoryWriteText(item)}`}
      onClick={() => void revoke(item)}
    >
      {working === item.id ? t("messages.memoryWriteRevoking") : t("messages.memoryWriteRevoke")}
    </button>
  );
  const label = single
    ? t(single.action === "patch" ? "messages.memoryWrittenPatch"
      : single.action === "remove" ? "messages.memoryWrittenRemove" : "messages.memoryWritten",
    { content: memoryWriteText(single) })
    : t("messages.memoryWrittenMany", { count: writes.length });

  return (
    <WriteNote
      label={label}
      title={t("messages.memoryWriteAria")}
      action={single ? undo(single) : undefined}
      icon={<Brain size={12} aria-hidden />}
      notice={notice}
    >
      {writes.map((item) => (
        <li key={item.id} className={styles.memoryWriteItem}>
          <span className={styles.memoryWriteLayer}>
            {t(MEMORY_WRITE_LAYERS[item.layer])}
          </span>
          <span className={styles.memoryWriteText}>
            {item.sourceSpaces?.length ? (
              <>
                {t("messages.memoryWritePromotion")} · {item.content.replace(/^跨科目薄弱点：/, "")}
                <br />{t("messages.memoryWriteSourceSpaces")} · {item.sourceSpaces.join(" · ")}
              </>
            ) : item.action === "remove" ? <del>{item.oldText}</del> : item.content}
            {item.action === "patch" && item.oldText && (
              <><br />{t("messages.memoryWriteBefore")} · {item.oldText}</>
            )}
          </span>
          {!single && undo(item)}
        </li>
      ))}
    </WriteNote>
  );
}

const SKILL_WRITE_LABELS = {
  create: "messages.methodLearned", patch: "messages.methodChanged", disable: "messages.methodStopped",
} as const;

/** 回复下方：AI 以后会照着做什么，以及撤销 */
function SkillWriteNote({ messageId, item }: { messageId: string; item: SkillWriteItem }) {
  const { t } = useI18n();
  const [working, setWorking] = useState(false);
  const [undone, setUndone] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const revoked = undone || item.revoked;
  // 内置技能的补充没有自己的名字，直接说内容
  const name = (item.extends ? item.description : item.name).replace(/[。.]$/, "");

  async function undo() {
    if (working || revoked) return;
    setWorking(true);
    setNotice(null);
    try {
      await chatApi.undoCustomSkillWrite(item.skillId, messageId, item.id);
      setUndone(true);
    } catch (error) {
      setNotice(t("messages.memoryWriteRevokeFailed", { detail: toApiError(error).message }));
    } finally {
      setWorking(false);
    }
  }

  return (
    <WriteNote
      label={revoked ? <del>{t(SKILL_WRITE_LABELS[item.action], { name })}</del> : t(SKILL_WRITE_LABELS[item.action], { name })}
      title={t("messages.methodAria", { name })}
      icon={<Sparkles size={12} aria-hidden />}
      notice={revoked ? t("messages.methodUndone") : notice}
      action={!revoked && (
        <button type="button" className={styles.memoryWriteRevoke} disabled={working}
          aria-label={`${t("messages.memoryWriteRevoke")}：${name}`} onClick={() => void undo()}>
          {t(working ? "messages.memoryWriteRevoking" : "messages.memoryWriteRevoke")}
        </button>
      )}
    >
      <li className={styles.memoryWriteItem}>
        <div className={styles.memoryWriteText}>
          {!item.extends && item.description && <>{item.description}<br /></>}
          <span className={styles.methodText}>{item.content}</span>
        </div>
      </li>
    </WriteNote>
  );
}

/** 点开后才读：显示的是这条做法现在的内容，可以当场停用 */
function UsedSkill({ id }: { id: string }) {
  const { t } = useI18n();
  const [skill, setSkill] = useState<CustomSkill | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  useEffect(() => {
    let live = true;
    chatApi.listCustomSkills()
      .then((items) => { if (live) setSkill(items.find((item) => item.id === id) ?? null); })
      .catch((reason) => { if (live) setError(toApiError(reason).message); });
    return () => { live = false; };
  }, [id]);

  async function stop() {
    setWorking(true);
    setError(null);
    try {
      setSkill(await chatApi.updateCustomSkill(id, { enabled: false }));
    } catch (reason) {
      setError(toApiError(reason).message);
    } finally {
      setWorking(false);
    }
  }

  return (
    <li className={styles.memoryWriteItem}>
      <div className={styles.memoryWriteText}>
        <span className={styles.methodText}>
          {error ?? (skill === undefined ? "…" : skill === null ? t("messages.methodDeleted") : skill.content)}
        </span>
      </div>
      {skill && (skill.enabled ? (
        <button type="button" className={styles.memoryWriteRevoke} disabled={working} onClick={() => void stop()}>
          {t("messages.methodStop")}
        </button>
      ) : <span>{t("messages.methodOff")}</span>)}
    </li>
  );
}

/** 回复下方：这次照着哪些学到的做法来 */
function UsedSkillsNote({ skills }: { skills: Array<{ id: string; name: string }> }) {
  const { t, lang } = useI18n();
  const names = skills.map((item) => item.name.replace(/[。.]$/, "")).join(lang === "en" ? ", " : "、");
  return (
    <WriteNote
      label={t("messages.methodUsed", { name: names })}
      title={t("messages.methodAria", { name: names })}
      icon={<Sparkles size={12} aria-hidden />}
      notice={null}
    >
      {skills.map((item) => <UsedSkill key={item.id} id={item.id} />)}
    </WriteNote>
  );
}

/** 超过该字符数或行数的消息可折叠 */
const FOLD_CHARS = 650;
const FOLD_LINES = 14;
const PIN_KEY_PREFIX = "knowgap.pins.v1.";
const SAVE_TO_PAGE_EVENT = "knowgap:save-to-page";

/** 流式回复先过一道平滑显示，再交给 Markdown 渲染 */
function SmoothMarkdown({ text, live, paused, sources, onOpenCitation }: {
  text: string;
  live: boolean;
  paused: boolean;
  sources?: readonly SourceReference[];
  onOpenCitation?: OpenCitation;
}) {
  const shown = useSmoothText(text, live, paused);
  // 卡片 JSON 逐字增长会反复重排，已经开始的卡片直接显示 full 中的当前内容；
  // 平滑显示已追平时无需再扫描，与 fastForwardWidgets 的早退条件一致
  const display = paused || shown === text ? shown : fastForwardWidgets(shown, text);
  // 选区冻结时保留当前可见内容，解除选区后再显示定稿。
  return <Markdown text={display} live={live || shown !== text} sources={sources} onOpenCitation={onOpenCitation} />;
}

/** 「正在输入」：三个点，读屏时不反复念 */
function TypingDots() {
  return <div className={bubbleStyles.typing} aria-hidden><i /><i /><i /></div>;
}

/** 助理的回复：写完一条发一条，不逐字蹦 */
function BubbleReply({ text, live, fresh, rush, paused, waiting, sources, onOpenCitation, onSettled }: {
  text: string;
  live: boolean;
  fresh: boolean;
  rush: boolean;
  paused: boolean;
  /** 下面另有一行说正在忙什么，就不再显示三个点 */
  waiting: boolean;
  sources?: readonly SourceReference[];
  onOpenCitation?: OpenCitation;
  onSettled: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const stack = useCallback(() => box.current?.firstElementChild, []);
  const [held, setHeld] = useState(text);
  if (!paused && held !== text) setHeld(text);
  const { limit, typing } = usePacedBubbles({ stack, text: held, live, fresh, rush, paused, onSettled });
  return (
    <div ref={box} className={cx(bubbleStyles.reply, limit !== Infinity && bubbleStyles.pacing)}>
      <Markdown text={held} bubbles bubbleLimit={limit} live={live} sources={sources} onOpenCitation={onOpenCitation} />
      {typing && !waiting && <TypingDots />}
    </div>
  );
}

function isLongText(text: string): boolean {
  return text.length > FOLD_CHARS || text.split("\n").length > FOLD_LINES;
}

function readPins(conversationId: string): string[] {
  try {
    const raw = localStorage.getItem(PIN_KEY_PREFIX + conversationId);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function pinPreview(text: string, max = 30): string {
  const { files, body } = parseFileMarkers(text);
  text = [files.map((file) => file.name).join("、"), body].filter(Boolean).join(" · ");
  const flat = text.replace(/```[\s\S]*?```/g, " ").replace(/[#>*_`~]/g, "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat || "（无文字内容）";
}

/** 隔了这么久再说话，就在中间标一次时间 */
const TIME_GAP_MS = 60 * 60 * 1000;

/** 气泡版式里居中的时间标记，如「昨天 14:36」；和上一条挨得近、或时间不合法时不显示 */
function timeMark(messages: readonly ChatMessage[], index: number, lang: Language): string | null {
  const at = new Date(messages[index].createdAt);
  const previous = index > 0 ? Date.parse(messages[index - 1].createdAt) : NaN;
  if (Number.isNaN(at.getTime()) || at.getTime() - previous < TIME_GAP_MS) return null;
  const locale = localeOf(lang);
  const time = at.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  const now = new Date();
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(at)) / 86_400_000);
  if (days === 0 || days === 1) {
    const day = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-days, "day");
    return `${day.charAt(0).toUpperCase()}${day.slice(1)} ${time}`;
  }
  const date = at.toLocaleDateString(locale, {
    month: "short", day: "numeric", weekday: "short",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${date} ${time}`;
}

interface MessageListProps {
  conversationId: string;
  messages: ChatMessage[];
  contextSummary?: ContextSummary | null;
  problems: Record<string, Problem>;
  memoriesById: Record<string, LearnerMemory>;
  /** 当前对话所属 Subject，用于标出来自其他 Subject 的记忆 */
  conversationSubjectId: string | null;
  subjectNames: Record<string, string>;
  phase: StreamPhase | null;
  followNonce: number;
  /** 会话流顶部插槽（如学习空间的 Today 分割线与开场引导） */
  topSlot?: ReactNode;
  /** 聊天气泡版式：AI 的每个自然段一个气泡（助理用）；默认是适合长讲解的通栏正文 */
  bubbles?: boolean;
  onRegenerate: () => void;
  onStartExercise: (problemId: string) => void;
  onOpenMemories: (ids: string[]) => void;
  onOpenSummary?: (threadId: string) => void;
  /** 主线支线卡的实时状态，按支线 id 取；没有对应支线时不渲染卡片 */
  threadStates?: Record<string, { title: string; executionStatus: ExecutionStatus | null; threadStatus: "open" | "resolved" | null }>;
  onConfirmProposal?: (messageId: string, proposalId: string) => Promise<string>;
  onResumeCheckpoint?: (messageId: string) => Promise<void>;
  onDecideTool?: (approvalId: string, allow: boolean) => void;
  onSendText?: (text: string) => Promise<boolean> | boolean;
  onOpenCitation?: OpenCitation;
  onReviewSuggestion?: (suggestion: StudySuggestion) => void;
  onStudySuggestionsChange?: (conversationId: string, messageId: string, next: StudySuggestion[]) => void;
  /** 外层若提供导航回调可无刷新打开资料；未提供时复用既有视图恢复机制。 */
  onOpenFile?: (documentId: string, subjectId: string | null) => void;
  collapseLong?: boolean;
  scrollTarget?: { messageId: string | null; threadId: string; nonce: number } | null;
  /** 右侧提问导航：平行对话常开，支线只在全屏时开 */
  showNav?: boolean;
}

const NEXT_LABEL = { quiz: "考考我", schedule: "排进日程", save_note: "存进笔记" } as const;
const NEXT_TEXT = { quiz: "考考我", schedule: "把接下来的复习排进日程", save_note: "把刚才讲的存进笔记" } as const;

function useSummaryCard() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const read = () => setVisible(Boolean(document.querySelector('[aria-label="学习小结"]')));
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  return visible;
}

function ExerciseCard({ problem, fallback }: { problem: Problem | undefined; fallback: string }) {
  const { t } = useI18n();
  return (
    <section className={styles.exercise} aria-label={t("messages.exerciseAria")}>
      <header className={styles.exerciseHead}>
        <Dumbbell size={13} aria-hidden />
        <span>{t("messages.exercise")}</span>
        {problem && <strong>{problem.title}</strong>}
      </header>
      {problem ? (
        <>
          <p className={styles.exerciseText}>{problem.statement}</p>
          {problem.inputSequence && problem.outputSequence && (
            <dl className={styles.sequences}>
              <div>
                <dt>{t("messages.pushOrder")}</dt>
                <dd>{problem.inputSequence.join("  ")}</dd>
              </div>
              <div>
                <dt>{t("messages.popOrder")}</dt>
                <dd>{problem.outputSequence.join("  ")}</dd>
              </div>
            </dl>
          )}
        </>
      ) : (
        <Markdown text={fallback} />
      )}
      <p className={styles.exerciseHint}>{t("messages.exerciseHint")}</p>
    </section>
  );
}

function ResumeCheckpoint({ onResume }: { onResume: () => Promise<void> }) {
  const { t } = useI18n();
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const resume = async () => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    try { await onResume(); }
    catch (error) { setError(toApiError(error).message); }
    finally { busy.current = false; setPending(false); }
  };
  return (
    <span>
      <button className={styles.inlineButton} onClick={() => void resume()} disabled={pending} aria-busy={pending}>
        <RotateCcw size={13} aria-hidden />{pending ? t("messages.restoring") : t("messages.resume")}
      </button>
      {error && <span className={styles.resumeError} role="alert">{error}</span>}
    </span>
  );
}

const EXECUTION_LABEL: Record<string, string> = {
  queued: "排队中", working: "进行中", waiting: "待确认", idle: "空闲", failed: "失败", cancelled: "已取消",
};

const PLAN_MARK: Record<string, { label: string; tone: "done" | "ask" | "start" | "skip" }> = {
  done: { label: "完成", tone: "done" },
  awaiting_learner: { label: "等你回答", tone: "ask" },
  in_progress: { label: "开始", tone: "start" },
  skipped: { label: "跳过", tone: "skip" },
};

/** 每个步骤只保留本轮最后一次变化；新增为待开始的步骤不单独标记 */
function planMarksOf(changes: PlanChange[] | undefined) {
  const last = new Map<string, PlanChange>();
  for (const change of changes ?? []) last.set(change.stepId || change.title, change);
  return [...last.entries()]
    .filter(([, change]) => PLAN_MARK[change.to])
    .map(([key, change]) => ({ key, title: change.title, ...PLAN_MARK[change.to] }));
}

function ContextCompressedMarker({ summary }: { summary: string }) {
  const { t } = useI18n();
  return (
    <details className={styles.contextCompressed}>
      <summary>{t("messages.contextCompressed")}</summary>
      <p>{summary}</p>
    </details>
  );
}

export function MessageList({
  conversationId, messages, contextSummary, problems, memoriesById, conversationSubjectId, subjectNames, phase, followNonce, topSlot, bubbles = false,
  onRegenerate, onStartExercise, onOpenMemories, onOpenSummary, onDecideTool, onConfirmProposal, onResumeCheckpoint,
  onSendText, onOpenCitation, onReviewSuggestion, onStudySuggestionsChange, onOpenFile, collapseLong = true, scrollTarget, threadStates, showNav = false,
}: MessageListProps) {
  const { t, tx, lang } = useI18n();
  const summaryCard = useSummaryCard();
  const compressionBoundary = contextSummary ? messages.findIndex((message) => message.seq > contextSummary.upToSeq) : -1;
  const compressionMarker = contextSummary && <ContextCompressedMarker key="context-compressed" summary={contextSummary.summary} />;
  const [fileNavigationError, setFileNavigationError] = useState("");
  const [, refreshFileMetadata] = useState(0);
  const sharedFileIds = [...new Set(messages.filter((message) => message.role === "user")
    .flatMap((message) => parseFileMarkers(message.content).files.map((file) => file.id)))];
  const missingFileIds = sharedFileIds.filter((id) => !recalledFile(id)).join(",");
  useFileRecognition(sharedFileIds);
  useEffect(() => {
    if (!missingFileIds) return;
    let cancelled = false;
    // 引用的资料可能来自其他空间，所以查全部
    void createMaterialClient().list()
      .then((materials) => {
        if (cancelled) return;
        const wanted = new Set(missingFileIds.split(","));
        for (const material of materials) {
          if (wanted.has(material.id)) rememberFile(materialToFile(material));
        }
        refreshFileMetadata((version) => version + 1);
      }).catch(() => { /* 资料服务暂不可用时仍显示文件名与类型 */ });
    return () => { cancelled = true; };
  }, [missingFileIds]);
  const [settledPrompts, setSettledPrompts] = useState<Set<string>>(new Set());
  const [sentActions, setSentActions] = useState<Set<string>>(new Set());
  const [pendingActions, setPendingActions] = useState<Set<string>>(new Set());
  const decidePreference = (id: string, allow: boolean) => {
    setSettledPrompts((current) => new Set(current).add(id));
    void chatApi.decidePreference(id, allow).catch(() => {
      setSettledPrompts((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    });
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [readingSelection, setReadingSelection] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const [settledIds, setSettledIds] = useState<ReadonlySet<string>>(new Set());
  const [foldOverride, setFoldOverride] = useState<Record<string, boolean>>({});
  const [savedId, setSavedId] = useState<string | null>(null);
  const [pinState, setPinState] = useState(() => ({ conversationId, ids: readPins(conversationId) }));
  if (pinState.conversationId !== conversationId) {
    setPinState({ conversationId, ids: readPins(conversationId) });
  }
  const pinnedIds = pinState.conversationId === conversationId ? pinState.ids : [];

  const togglePin = (messageId: string) => {
    const next = pinnedIds.includes(messageId) ? pinnedIds.filter((id) => id !== messageId) : [...pinnedIds, messageId];
    setPinState({ conversationId, ids: next });
    try { localStorage.setItem(PIN_KEY_PREFIX + conversationId, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const jumpToMessage = (messageId: string) => {
    const target = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`);
    if (!target) return;
    following.current = false;
    target.scrollIntoView({ block: "start", behavior: scrollBehavior() });
    target.classList.add(styles.flash);
    window.setTimeout(() => target.classList.remove(styles.flash), 1600);
  };

  const saveToPage = (message: ChatMessage) => {
    window.dispatchEvent(new CustomEvent(SAVE_TO_PAGE_EVENT, { detail: { content: message.content } }));
    setSavedId(message.id);
    window.setTimeout(() => setSavedId((current) => (current === message.id ? null : current)), 1800);
  };

  /** 超长且非流式的消息可折叠；用户长消息默认折叠，AI 回复默认展开 */
  const foldState = (message: ChatMessage) => {
    // 气泡已经把长回复拆短了，只折叠用户贴进来的长文本
    if (!collapseLong || (bubbles && message.role === "assistant")) return { long: false, folded: false };
    const long = message.status !== "streaming" && message.content !== "" && isLongText(message.content);
    const folded = long && (foldOverride[message.id] ?? message.role === "user");
    return { long, folded };
  };
  const toggleFold = (message: ChatMessage, folded: boolean) =>
    setFoldOverride((prev) => ({ ...prev, [message.id]: !folded }));

  const pinnedMessages = pinnedIds
    .map((id) => messages.find((message) => message.id === id))
    .filter((message): message is ChatMessage => Boolean(message));

  const toBottom = useCallback(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, []);

  const lastScrollTop = useRef(0);
  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const near = element.scrollHeight - element.scrollTop - element.clientHeight < 96;
    // 自动滚到底的那次滚动事件到达时，流式内容可能又长了一截；只有 scrollTop 变小（学习者往上翻）才停止跟随
    if (near) following.current = true;
    else if (element.scrollTop < lastScrollTop.current) following.current = false;
    lastScrollTop.current = element.scrollTop;
    setShowJump(!following.current);
  };

  useEffect(() => {
    const selected = () => {
      const selection = window.getSelection();
      const active = Boolean(selection && !selection.isCollapsed && selection.anchorNode && scrollRef.current?.contains(selection.anchorNode));
      setReadingSelection(active);
      if (active) { following.current = false; setShowJump(true); }
    };
    document.addEventListener("selectionchange", selected);
    return () => document.removeEventListener("selectionchange", selected);
  }, []);

  useLayoutEffect(() => {
    if (following.current && !readingSelection) toBottom();
  }, [messages, readingSelection, toBottom]);

  // 卡片、公式、图片在渲染之后还会继续变高：跟随时一并贴住底部，选中文字阅读时不动
  useEffect(() => {
    const list = listRef.current;
    if (!list || readingSelection) return;
    const observer = new ResizeObserver(() => { if (following.current) toBottom(); });
    observer.observe(list);
    return () => observer.disconnect();
  }, [readingSelection, toBottom]);

  useEffect(() => {
    if (!scrollTarget) return;
    const root = scrollRef.current;
    if (!root) return;
    const byId = scrollTarget.messageId
      ? root.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(scrollTarget.messageId)}"]`)
      : null;
    const target = byId ?? root.querySelector<HTMLElement>(`[data-thread-summary="${CSS.escape(scrollTarget.threadId)}"]`);
    if (!target) return;
    following.current = false;
    setShowJump(true);
    target.scrollIntoView({ block: "center", behavior: scrollBehavior() });
    target.classList.add(styles.flash);
    const timer = window.setTimeout(() => target.classList.remove(styles.flash), 1600);
    return () => window.clearTimeout(timer);
  }, [scrollTarget]);

  useLayoutEffect(() => {
    following.current = true;
    setShowJump(false);
    toBottom();
  }, [followNonce, conversationId, toBottom]);

  // 只有刚发出和正在生成的这一轮淡入上移；打开旧对话时不整屏一起动
  const rows = useRef<{ conversationId: string | null; known: Set<string>; fresh: Set<string> }>(null);
  if (rows.current?.conversationId !== conversationId) {
    const firstRound = phase !== null && messages.length <= 2;
    rows.current = { conversationId, known: new Set(firstRound ? [] : messages.map((message) => message.id)), fresh: new Set() };
  }
  messages.forEach((message, index) => {
    const { known, fresh } = rows.current!;
    if (known.has(message.id)) return;
    known.add(message.id);
    if (phase !== null && index >= messages.length - 2) fresh.add(message.id);
  });
  const enter = (id: string) => rows.current!.fresh.has(id) && styles.rowEnter;

  const eventIds = new Set(messages.filter((message) => message.role === "user" && message.systemEvent)
    .map((message) => message.id));
  const last = [...messages].reverse().find((message) => !message.spaceOutlineCard && !isHiddenSystemMessage(message, eventIds));
  // 隐藏的系统事件不是学习者发言，不参与「最后一条用户消息」相关逻辑
  const lastUser = [...messages].reverse().find((message) => message.role === "user" && !message.systemEvent);
  const firstLatestTurnIdx = lastUser
    ? messages.findIndex((m, idx) => idx > messages.indexOf(lastUser) && m.role === "assistant")
    : -1;
  const navEntries = showNav
    ? navTurns(
      messages,
      (message) => message.kind !== "exercise" && !isHiddenSystemMessage(message, eventIds),
      (message) => pinPreview(message.content, 80),
    )
    : [];

  return (
    <WidgetScopeContext.Provider value={conversationId}>
    <MemoriesByIdContext.Provider value={memoriesById}>
    <div className={styles.wrap}>
      <div ref={scrollRef} className={styles.scroll} onScroll={onScroll}>
        <div ref={listRef} className={cx(styles.list, bubbles && styles.bubbleList)} role="log" aria-live="polite" aria-relevant="additions">
          {topSlot}
          {fileNavigationError && <p className={styles.fileNavigationError} role="alert">{fileNavigationError}</p>}
          {pinnedMessages.length > 0 && (
            <nav className={styles.pinBar} aria-label={t("messages.pinBar")}>
              <Pin size={12} className={styles.pinBarIcon} aria-hidden />
              <span className={styles.pinCount}>{String(pinnedMessages.length).padStart(2, "0")}</span>
              {pinnedMessages.map((pinned, pinIdx) => (
                <button
                  key={pinned.id}
                  type="button"
                  className={styles.pinChip}
                  onClick={() => jumpToMessage(pinned.id)}
                  title={pinPreview(pinned.content)}
                >
                  <span className={styles.pinIndex} aria-hidden>{String(pinIdx + 1).padStart(2, "0")}</span>
                  <span className={styles.pinText}>{pinPreview(pinned.content)}</span>
                </button>
              ))}
            </nav>
          )}
          {messages.map((message, index) => {
            if (message.kind === "exercise") {
              return (
                <div key={message.id} className={styles.row}>
                  <ExerciseCard problem={message.problemId ? problems[message.problemId] : undefined} fallback={message.content} />
                </div>
              );
            }
            if (message.role === "user") {
              if (isHiddenSystemMessage(message, eventIds)) {  // 隐藏事件：学习者看不到这条消息
                // 定时任务开口了就标一下是哪个任务，免得像凭空冒出来的
                const spoke = message.systemEvent?.title
                  && messages.some((item) => item.replyTo === message.id && item.content !== "");
                return spoke
                  ? <p key={message.id} className={styles.timeMark}>{tx("定时任务")} · {message.systemEvent!.title}</p>
                  : null;
              }
              const { files, body } = parseFileMarkers(message.content);
              const quoted = body.startsWith(">") ? splitLeadingQuote(body) : null;
              const text = quoted?.body ?? body;
              const attempt = message.attempt ? ASSESSMENT[message.attempt.assessment] : null;
              const userFold = foldState({ ...message, content: body });
              const userPinned = pinnedIds.includes(message.id);
              const userActions = (
                <div className={bubbles ? styles.bubbleIcons : styles.plain}>
                  <button
                    className={cx(styles.action, userPinned && styles.actionOn)}
                    onClick={() => togglePin(message.id)}
                    aria-pressed={userPinned}
                    aria-label={userPinned ? t("messages.unpin") : t("messages.pin")}
                    title={userPinned ? t("messages.unpinTitle") : t("messages.pinTitle")}
                  >
                    {userPinned ? <PinOff size={13} aria-hidden /> : <Pin size={13} aria-hidden />}
                    <span>{userPinned ? t("messages.unpin") : t("messages.pin")}</span>
                  </button>
                  <CopyButton text={message.content} className={styles.action} />
                </div>
              );
              return (
                <div key={message.id} data-msg-id={message.id} className={cx(styles.row, styles.userRow, enter(message.id))}>
                  {files.length > 0 && <div className={styles.userFiles} role="list" aria-label={t("messages.attachments")}>
                    {files.map((file) => {
                      const attachment = recalledFile(file.id);
                      return <FileCard key={file.id} name={attachment?.name ?? file.name} kind={attachment?.kind}
                        scale={attachment ? scaleOf(attachment) : undefined} notes={attachment?.notes} recognizing={attachment?.recognizing} onOpen={() => {
                          const home = attachment ? attachment.subjectId : conversationSubjectId;
                          if (onOpenFile) { onOpenFile(file.id, home); return; }
                          if (phase === "connecting" || phase === "streaming") {
                            setFileNavigationError(t("messages.fileNavWait"));
                            return;
                          }
                          try { openFileLibrary(home); }
                          catch (error) { setFileNavigationError(error instanceof Error ? error.message : t("messages.fileNavFallback")); }
                        }} />;
                    })}
                  </div>}
                  {body && <div className={bubbles ? styles.userBubbleRow : styles.plain}>
                    {bubbles && userActions}
                    <div className={cx(styles.userBubble, userFold.folded && styles.folded)}>
                      {quoted?.quote && <div className={styles.userQuote}><Markdown text={quoted.quote} renderWidgets={false} /></div>}
                      {hasVisionMarker(text) ? <VisionMarkedText text={text} /> : text}
                    </div>
                  </div>}
                  {(message.dispatchedThreads ?? []).map(({ threadId }) => {
                    const state = threadStates?.[threadId];
                    if (!state) return null;  // 支线已删除或尚未加载：不渲染坏卡
                    const resolved = state.threadStatus === "resolved";
                    const status = state.executionStatus;
                    return (
                      <button
                        key={threadId}
                        type="button"
                        className={styles.threadPill}
                        onClick={() => onOpenSummary?.(threadId)}
                        title={state.title}
                        aria-label={tx("查看支线：{title}", { title: state.title })}
                      >
                        <i className={cx(styles.pillDot, resolved ? styles.dot_resolved
                          : status && status !== "idle" ? styles[`dot_${status}`] : styles.dot_hollow)} aria-hidden />
                        {resolved ? <span className={styles.pillId}>{tx("已解决")}</span>
                          : status && <span className={styles.pillId}>{tx(EXECUTION_LABEL[status] ?? status)}</span>}
                        <span className={styles.pillTitle}>{state.title}</span>
                      </button>
                    );
                  })}
                  <div className={styles.userMeta}>
                    {userFold.long && (
                      <button className={styles.foldToggle} onClick={() => toggleFold(message, userFold.folded)} aria-expanded={!userFold.folded}>
                        {userFold.folded ? <ChevronDown size={12} aria-hidden /> : <ChevronUp size={12} aria-hidden />}
                        {userFold.folded ? t("messages.expand") : t("messages.collapse")}
                      </button>
                    )}
                    {message.attempt && attempt && (
                      <span className={cx(styles.note, attempt.tone)} title={t("messages.evidenceTitle", { evidence: message.attempt.evidence })}>
                        <BookOpenCheck size={12} aria-hidden />
                        {t("messages.exerciseResult", { label: t(attempt.labelKey) })}
                        {message.attempt.issue && <span className={styles.noteDetail}>{t("messages.issue", { issue: message.attempt.issue })}</span>}
                      </span>
                    )}
                    {message.memoryChanges.length > 0 && (
                      <button
                        className={cx(styles.note, styles.memoryNote)}
                        onClick={() => onOpenMemories(message.memoryChanges.map((change) => change.memory.id))}
                        title={t("messages.viewMemory")}
                      >
                        <Brain size={12} aria-hidden />
                        {onlyInferredChanges(message.memoryChanges)
                          ? t("messages.memoryInferred")
                          : message.memoryChanges[0].action === "created" ? t("messages.memoryCreated") : t("messages.memoryUpdated")}
                        {message.memoryChanges[0].memory.summary}
                        {message.memoryChanges.length > 1 && t("messages.memoryMore", { count: message.memoryChanges.length })}
                      </button>
                    )}
                    {!(bubbles && body) && userActions}
                  </div>
                </div>
              );
            }
            const showNewDivider = index === firstLatestTurnIdx && Boolean(conversationSubjectId);
            if (message.threadSummary) {
              const card = message.threadSummary;
              return (
                <div key={message.id} data-msg-id={message.id} data-thread-summary={card.threadId} className={styles.row}>
                  {showNewDivider && (
                    <div className={styles.newLine} aria-hidden>
                      <span>{tx("以下是新消息")}</span>
                    </div>
                  )}
                  <button
                    type="button"
                    className={styles.resolvedThread}
                    onClick={() => onOpenSummary?.(card.threadId)}
                    aria-label={t("messages.threadResolvedAria", { title: card.title })}
                    title={card.title}
                  >
                    <CheckCircle2 size={16} aria-hidden />
                    <span className={styles.resolvedThreadTitle}>{card.title}</span>
                  </button>
                </div>
              );
            }
            // 唤醒回合的回复还没有可见内容时不渲染，避免先冒出空气泡（含只能看到思考过程的情况）
            if (isHiddenSystemMessage(message, eventIds)) return null;
            const streaming = message.status === "streaming";
            const isLast = message === last && message.replyTo === lastUser?.id;
            const fresh = rows.current!.fresh.has(message.id);
            // 助理的话还没一条条发完：回复下面的卡片、来源和按钮等说完再出现
            const settling = bubbles && fresh && message === last && message.status === "complete"
              && message.content !== "" && !settledIds.has(message.id);
            const writing = streaming || settling;
            // 计划属于整段对话，由输入框上方的计划条展示；这里只在发生变化的回复里留一行时间线标记
            const planMarks = planMarksOf(message.planChanges);
            // 输出无法解析时沿用下方的通用工具清单。
            const quietWeb = (name: string) => Boolean(bubbles) && ASSISTANT_WEB_TOOLS.has(name);
            const widgetCalls = message.toolCalls.filter((call) => isToolResultWidgetType(call.name) && !quietWeb(call.name));
            const activeWidgets = widgetCalls.filter((call) => hasToolResultWidget(call, streaming, conversationSubjectId));
            const visibleTools = message.toolCalls.filter((call) => ![
              "dispatch_thread", "propose_threads", "report_progress", "exercise_reference", "plan_steps", "update_plan", "task_list",
              "propose_review",
            ].includes(call.name) && !PAGE_TOOLS.has(call.name) && !ASSISTANT_HIDDEN_TOOLS.has(call.name) && !quietWeb(call.name) && !AGENDA_TOOLS.has(call.name) && !SCHEDULE_TOOLS.has(call.name) && !activeWidgets.includes(call));
            const runningAssistantTool = streaming
              ? message.toolCalls.find((call) => !call.output && (ASSISTANT_HIDDEN_TOOLS.has(call.name) || quietWeb(call.name)))
              : undefined;
            const runningTool = streaming ? message.toolCalls.find((call) => !call.output && (
              visibleTools.includes(call) || call.name === RUN_CODE_TOOL || call.name === CHEATSHEET_TOOL
            )) : undefined;
            // 写一页要等上一阵：不管前面有没有说过话，都让人知道正在写
            const longTool = streaming ? message.writingTool
              ?? message.toolCalls.find((call) => !call.output && PAGE_TOOLS.has(call.name))?.name : undefined;
            const agendaCalls = widgetCalls.filter((call) => AGENDA_TOOLS.has(call.name));
            const webCalls = widgetCalls.filter((call) => call.name === WEB_SEARCH_TOOL);
            const resultCalls = widgetCalls.filter((call) => !agendaCalls.includes(call) && !webCalls.includes(call));
            const used = message.usedMemoryIds.filter((id) => memoriesById[id]);
            const outside = [...new Set(used.map((id) => memoriesById[id].subjectId)
              .filter((id): id is string => Boolean(id) && id !== conversationSubjectId))];
            const outsideCount = used.filter((id) => outside.includes(memoriesById[id].subjectId ?? "")).length;
            const suggested = message.suggestedProblemId ? problems[message.suggestedProblemId] : undefined;
            const fold = foldState(message);
            const pinned = pinnedIds.includes(message.id);
            const finished = message.status === "complete" && message.content !== "";
            return (
              <div key={message.id} data-msg-id={message.id} className={cx(styles.row, styles.assistantRow, enter(message.id))}>
                {showNewDivider && (
                  <div className={styles.newLine} aria-hidden>
                    <span>{tx("以下是新消息")}</span>
                  </div>
                )}
                {planMarks.length > 0 && (
                  <div className={styles.planMarks} role="status">
                    {planMarks.map((mark) => (
                      <span key={mark.key} className={cx(styles.planMark, styles[`planMark_${mark.tone}`])}>
                        {mark.tone === "done" ? <CheckCircle2 size={12} aria-hidden />
                          : mark.tone === "ask" ? <CircleAlert size={12} aria-hidden />
                            : <Circle size={12} aria-hidden />}
                        <span>{tx(mark.label)}：{mark.title}</span>
                      </span>
                    ))}
                  </div>
                )}
                {message.taskList && <TaskList tasks={message.taskList} live={streaming} />}
                {message.toolContextSummary && <ContextCompressedMarker summary={message.toolContextSummary} />}
                {[...agendaCalls, ...webCalls, ...resultCalls].map((call) => (
                  <div key={call.id} className={bubbles ? styles.bubbleTool : styles.plain}>
                    <ToolResultWidget call={call} live={streaming} subjectId={conversationSubjectId} />
                  </div>
                ))}
                {message.toolCalls.filter((call) => SCHEDULE_TOOLS.has(call.name)).map((call) => (
                  <div key={call.id} className={styles.bubbleCard}><ScheduleToolCard call={call} /></div>
                ))}
                {message.reviewProposal && (
                  <ReviewProposalCard
                    conversationId={conversationId} messageId={message.id} proposal={message.reviewProposal}
                    disabled={message.status !== "complete"}
                  />
                )}
                {message.routeDraft && (
                  <RouteDraftCard key={message.routeDraft.id} conversationId={conversationId} messageId={message.id}
                    draft={message.routeDraft} disabled={message.status !== "complete"} />
                )}
                {visibleTools.length > 0 && (
                  <div className={cx(styles.toolChecklist, styles.traceBox)}>
                    <div className={styles.traceHead}>
                      <span className={styles.traceTitle}>{t("messages.toolCalls")}</span>
                      <span className={styles.traceBadge}>
                        {t("messages.toolSteps", { done: visibleTools.filter((call) => Boolean(call.output)).length, total: visibleTools.length })}
                      </span>
                    </div>
                    {visibleTools.map((call) => {
                      const done = Boolean(call.output);
                      return (
                        <details key={call.id} className={styles.toolCheckItem}>
                          <summary>
                            <ChevronRight size={12} className={styles.traceChevron} aria-hidden />
                            {done ? (
                              call.ok ? (
                                <CheckCircle2 size={14} className={styles.toolIconDone} aria-hidden />
                              ) : (
                                <CircleAlert size={14} className={styles.toolIconFail} aria-hidden />
                              )
                            ) : (
                              <CircleDashed size={14} className={styles.toolIconSpin} aria-hidden />
                            )}
                            <span className={styles.toolName}>{tx(TOOL_LABELS[call.name] ?? call.name)}</span>
                            <span className={styles.toolStatus}>{done ? (call.ok ? t("messages.toolDone") : t("messages.toolStatusFailed")) : t("messages.toolRunningShort")}</span>
                          </summary>
                          {call.arguments && <pre>{call.arguments}</pre>}
                          {call.output && <pre>{call.output}</pre>}
                        </details>
                      );
                    })}
                  </div>
                )}
                {message.pendingApproval && onDecideTool && (
                  <div className={styles.approval}>
                    <p>{t("messages.allowTool", { name: tx(TOOL_LABELS[message.pendingApproval.name] ?? message.pendingApproval.name) })}</p>
                    <pre>{message.pendingApproval.arguments}</pre>
                    <div>
                      <button onClick={() => onDecideTool(message.pendingApproval!.id, false)}>{t("messages.deny")}</button>
                      <button className={styles.approvalPrimary} onClick={() => onDecideTool(message.pendingApproval!.id, true)}>{t("messages.allow")}</button>
                    </div>
                  </div>
                )}
                {/* 助理像聊天，不展示思考过程 */}
                {message.reasoning && !bubbles && (
                  <ReasoningBlock text={message.reasoning} streaming={streaming} answering={message.content !== ""} />
                )}
                {message.content ? (
                  <div className={bubbles ? styles.bubbleBlock : undefined}>
                    <div
                      className={cx(streaming && !bubbles && styles.streaming, fold.folded && styles.folded)}
                      {...{ [SELECTABLE_ATTR]: "" }}
                      {...(finished && !bubbles && message.content.length >= 80 ? { "data-coachmark": "select" } : {})}
                    >
                      {bubbles ? (
                        <BubbleReply
                          text={message.content}
                          live={streaming}
                          fresh={fresh}
                          rush={message !== last || (!streaming && message.status !== "complete")}
                          paused={readingSelection}
                          waiting={Boolean(longTool)}
                          sources={message.sources}
                          onOpenCitation={onOpenCitation}
                          onSettled={() => setSettledIds((ids) => (ids.has(message.id) ? ids : new Set(ids).add(message.id)))}
                        />
                      ) : (
                        <SmoothMarkdown
                          text={message.content}
                          live={streaming}
                          paused={readingSelection}
                          sources={message.sources}
                          onOpenCitation={onOpenCitation}
                        />
                      )}
                    </div>
                    {fold.long && (
                      <button
                        className={cx(styles.foldToggle, styles.foldToggleBlock)}
                        onClick={() => toggleFold(message, fold.folded)}
                        aria-expanded={!fold.folded}
                      >
                        {fold.folded ? <ChevronDown size={12} aria-hidden /> : <ChevronUp size={12} aria-hidden />}
                        {fold.folded ? t("messages.expand") : t("messages.collapse")}
                      </button>
                    )}
                    {bubbles && !writing && message.status !== "failed" && (
                      <div className={cx(styles.bubbleIcons, styles.bubbleActions)} role="group" aria-label={t("messages.messageActions")}>
                        <CopyButton text={message.content} className={styles.action} />
                        <button
                          type="button"
                          className={cx(styles.action, pinned && styles.actionOn)}
                          onClick={() => togglePin(message.id)}
                          aria-pressed={pinned}
                          aria-label={pinned ? t("messages.unpin") : t("messages.pin")}
                          title={pinned ? t("messages.unpinTitle") : t("messages.pinTitle")}
                        >
                          {pinned ? <PinOff size={13} aria-hidden /> : <Pin size={13} aria-hidden />}
                        </button>
                        {isLast && (
                          <button
                            type="button"
                            className={styles.action}
                            onClick={onRegenerate}
                            disabled={phase !== null && phase !== "analyzing"}
                            aria-label={t("messages.regenerate")}
                            title={t("messages.regenerate")}
                          >
                            <RotateCcw size={13} aria-hidden />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ) : longTool ? null : streaming && bubbles && !runningAssistantTool && !runningTool ? (
                  <TypingDots />
                ) : (streaming && !message.reasoning) || (streaming && bubbles) ? (
                  <div className={bubbles ? styles.typing : styles.plain}>
                    <WorkingIndicator label={runningAssistantTool
                      ? tx(quietWeb(runningAssistantTool.name) ? "正在查网页" : "正在查看学情")
                      : runningTool
                        ? t("messages.thinkingTool", { name: tx(TOOL_LABELS[runningTool.name] ?? runningTool.name) })
                        : t("messages.thinking")} />
                  </div>
                ) : null}

                {longTool && (
                  <div className={bubbles ? styles.typing : styles.plain}>
                    <WorkingIndicator label={PAGE_TOOL_RUNNING[longTool] ? tx(PAGE_TOOL_RUNNING[longTool])
                      : t("messages.thinkingTool", { name: tx(TOOL_LABELS[longTool] ?? longTool) })} />
                  </div>
                )}

                {bubbles && !writing && message.content !== "" && <WebSources calls={message.toolCalls} />}

                {/* 放在正文之后：先看到结论再看卡片，回复完成时也不会把正文往下顶 */}
                {!writing && message.studySuggestions?.length > 0 && (
                  <div key={`${conversationId}:${message.id}`} className={bubbles ? styles.bubbleCard : styles.plain}>
                    <StudySuggestionsCard
                      conversationId={conversationId}
                      messageId={message.id}
                      suggestions={message.studySuggestions}
                      disabled={message.status !== "complete"}
                      onReview={onReviewSuggestion}
                      onSuggestionsChange={onStudySuggestionsChange}
                    />
                  </div>
                )}

                {!settling && message.files && message.files.length > 0 && <GeneratedFiles files={message.files} />}
                {!settling && message.pages && message.pages.length > 0 && <PageCards pages={message.pages} />}

                {message.threadProposals && message.threadProposals.length > 0 && (
                  <ThreadProposals
                    proposals={message.threadProposals}
                    disabled={message.status !== "complete"}
                    onConfirm={onConfirmProposal ? (id) => onConfirmProposal(message.id, id) : undefined}
                    onOpen={onOpenSummary}
                  />
                )}

                {message.status === "failed" && (
                  <div className={styles.failure} role="alert">
                    <CircleAlert size={14} aria-hidden />
                    <div>
                      <p className={styles.failureTitle}>{message.content ? t("messages.interrupted") : t("messages.noResponse")}</p>
                      <p>{message.error ?? t("messages.modelFailed")}</p>
                      {message.checkpointBlockedReason && <p>{message.checkpointBlockedReason}</p>}
                    </div>
                    {message.checkpointAvailable && onResumeCheckpoint ? (
                      <ResumeCheckpoint onResume={() => onResumeCheckpoint(message.id)} />
                    ) : isLast && !message.checkpointBlockedReason && (
                      <button className={styles.inlineButton} onClick={onRegenerate} disabled={phase !== null && phase !== "analyzing"}>
                        <RotateCcw size={13} aria-hidden />
                        {t("common.retry")}                      </button>
                    )}
                  </div>
                )}
                {message.status === "cancelled" && (
                  <p className={styles.stopped}>
                    <CircleStop size={13} aria-hidden />
                    {message.content ? t("messages.stoppedPartial") : t("messages.stopped")}
                  </p>
                )}
                {message.truncated && <p className={styles.stopped}>{t("messages.truncated")}</p>}

                {finished && (message.preferencePrompt || message.nextActions?.length > 0) && (
                  <div className={styles.nudges}>
                    {message.preferencePrompt && !settledPrompts.has(message.preferencePrompt.id) && (
                      <p className={styles.nudge}>
                        <span>{message.preferencePrompt.text}</span>
                        <button type="button" onClick={() => decidePreference(message.preferencePrompt!.id, true)}>{t("messages.rememberPreference")}</button>
                        <button type="button" onClick={() => decidePreference(message.preferencePrompt!.id, false)}>{t("messages.dismissPreference")}</button>
                      </p>
                    )}
                    <div className={styles.nudge}>
                      {(message.nextActions ?? []).filter((action) => {
                        if (sentActions.has(`${message.id}:${action}`)) return false;
                        if ((action === "schedule" || action === "save_note") && summaryCard) return false;
                        return Boolean(onSendText);
                      }).map((action) => (
                        <button
                          key={action}
                          type="button"
                          className={styles.nextBtn}
                          disabled={pendingActions.has(`${message.id}:${action}`)}
                          onClick={async () => {
                            const key = `${message.id}:${action}`;
                            setPendingActions((current) => new Set(current).add(key));
                            try {
                              const accepted = await onSendText?.(tx(NEXT_TEXT[action]));
                              if (accepted) setSentActions((current) => new Set(current).add(key));
                            } finally {
                              setPendingActions((current) => { const next = new Set(current); next.delete(key); return next; });
                            }
                          }}
                        >
                          {tx(NEXT_LABEL[action])}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {!settling && message.sources.length > 0 && (
                  <ul className={styles.sources}>
                    {message.sources.map((source) => {
                      const content = (
                        <>
                          <FileText size={12} aria-hidden />
                          {tx(source.label)}
                          {source.source && (
                            <span className={styles.sourceTag}>
                              {t(source.source === "space" ? "sources.space" : "sources.general")}
                            </span>
                          )}
                          · {source.title}
                          {source.page ? t("messages.sourcePage", { page: source.page }) : ""}
                        </>
                      );
                      return (
                        <li key={source.id} title={source.excerpt}>
                          {onOpenCitation ? (
                            <button
                              type="button"
                              className={previewStyles.citationEntry}
                              aria-label={t("sources.open", { title: source.title })}
                              onClick={() => onOpenCitation(toCitationOpenRequest(source))}
                            >
                              {content}
                            </button>
                          ) : content}
                        </li>
                      );
                    })}
                  </ul>
                )}

                {!settling && <MemoryWriteNote
                  conversationId={message.conversationId}
                  messageId={message.id}
                  items={message.memoryWrites}
                />}
                {!writing && message.usedSkills && message.usedSkills.length > 0 && <UsedSkillsNote skills={message.usedSkills} />}
                {!writing && message.skillWrites?.map((item) => (
                  <SkillWriteNote key={item.id} messageId={message.id} item={item} />
                ))}

                {!writing && (
                  <div className={cx(styles.assistantMeta, styles.metaBar)}>
                    {used.length > 0 && (
                      <button className={cx(styles.note, styles.memoryNote)} onClick={() => onOpenMemories(used)}>
                        <Brain size={12} aria-hidden />
                        {t("messages.memoryUsed", { count: used.length })}
                        {outside.length > 0 &&
                          t("messages.memoryOutside", {
                            count: outsideCount,
                            name: subjectNames[outside[0]] ?? t("memory.general"),
                            more: outside.length > 1 ? t("messages.memoryOutsideMore") : "",
                          })}
                      </button>
                    )}
                    {suggested && (
                      <button
                        className={cx(styles.note, styles.exerciseNote)}
                        onClick={() => onStartExercise(suggested.id)}
                        disabled={phase !== null && phase !== "analyzing"}
                      >
                        <Dumbbell size={12} aria-hidden />
                        {t("messages.exerciseSuggest", { title: suggested.title })}
                      </button>
                    )}
                    {!bubbles && message.content && message.status !== "failed" && (
                      <div className={styles.actionGroup} role="group" aria-label={t("messages.messageActions")}>
                        <CopyButton text={message.content} className={styles.action} />
                        <button
                          className={cx(styles.action, pinned && styles.actionOn)}
                          onClick={() => togglePin(message.id)}
                          aria-pressed={pinned}
                          title={pinned ? t("messages.unpinTitle") : t("messages.pinTitle")}
                        >
                          {pinned ? <PinOff size={13} aria-hidden /> : <Pin size={13} aria-hidden />}
                          <span>{pinned ? t("messages.unpin") : t("messages.pin")}</span>
                        </button>
                        {finished && (
                          <button
                            className={cx(styles.action, savedId === message.id && styles.actionOn)}
                            onClick={() => saveToPage(message)}
                            title={t("messages.saveToNotesTitle")}
                          >
                            <FileDown size={13} aria-hidden />
                            <span>{savedId === message.id ? t("messages.savedToNotes") : t("messages.saveToNotes")}</span>
                          </button>
                        )}
                      </div>
                    )}
                    {isLast && message.status !== "failed" && !(bubbles && message.content) && (
                      <button className={styles.action} onClick={onRegenerate} disabled={phase !== null && phase !== "analyzing"}>
                        <RotateCcw size={13} aria-hidden />
                        <span>{t("messages.regenerate")}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          }).flatMap((row, index) => {
            const time = bubbles && row ? timeMark(messages, index, lang) : null;
            return [
              ...(index === compressionBoundary ? [compressionMarker] : []),
              ...(time ? [<p key={`time-${messages[index].id}`} className={styles.timeMark}>{time}</p>] : []),
              row,
            ];
          })}
          {compressionBoundary < 0 && compressionMarker}
          {last?.role === "user" && phase === null && (
            <div className={cx(styles.row, styles.assistantRow)}>
              <div className={styles.failure}>
                <CircleAlert size={14} aria-hidden />
                <div>
                  <p className={styles.failureTitle}>{t("messages.noReplyTitle")}</p>
                  <p>{t("messages.noReplyBody")}</p>
                </div>
                <button className={styles.inlineButton} onClick={onRegenerate}>
                  <RotateCcw size={13} aria-hidden />
                  {t("messages.generateReply")}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      <SelectionToolbar
        scopeRef={scrollRef}
        conversationId={conversationId}
        canSaveToPage={Boolean(conversationSubjectId)}
        canSend={phase !== "connecting"}
      />
      {showNav && <MessageNav entries={navEntries} scrollRef={scrollRef} onJump={jumpToMessage} />}
      {showJump && (
        <button className={styles.jump} onClick={() => { window.getSelection()?.removeAllRanges(); following.current = true; setReadingSelection(false); setShowJump(false); toBottom(); }}>
          <ArrowDown size={14} aria-hidden />
          {t("messages.backToBottom")}
        </button>
      )}
    </div>
    </MemoriesByIdContext.Provider>
    </WidgetScopeContext.Provider>
  );
}
