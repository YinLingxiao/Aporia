"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ChevronRight } from "lucide-react";
import { agendaApi } from "@/lib/agenda/api";
import {
  AGENDA_CHANGED_EVENT,
  type AgendaFeed, type AgendaTask,
} from "@/lib/agenda/types";
import type { ConversationSummary } from "@/lib/chat/types";
import { useI18n } from "@/components/LanguageProvider";
import { cx } from "@/lib/cx";
import styles from "./TodayPanel.module.css";

interface TodayPanelProps {
  conversations: ConversationSummary[];
  onPlanReview: () => void;
  onOpenConversation: (id: string) => void;
}

function localDay() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** A task becomes actionable at either its scheduled date or its deadline. */
function dueDay(task: AgendaTask) {
  return [task.scheduledDate, task.scheduledStartAt?.slice(0, 10), task.deadlineDate]
    .filter((day): day is string => Boolean(day)).sort()[0] ?? null;
}

export function TodayPanel(props: TodayPanelProps) {
  const { tx } = useI18n();
  const [feed, setFeed] = useState<AgendaFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [completionError, setCompletionError] = useState("");
  const pendingIds = useRef(new Set<string>());
  const requestId = useRef(0);

  useEffect(() => {
    let live = true;
    const refresh = async () => {
      const id = ++requestId.current;
      try {
        const next = await agendaApi.feed();
        if (!live || id !== requestId.current) return;
        setFeed(next);
        setFailed(false);
      } catch {
        if (live && id === requestId.current) setFailed(true);
      } finally {
        if (live && id === requestId.current) setLoading(false);
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    void refresh();
    window.addEventListener(AGENDA_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    // Also roll today's list over when the home screen is left open overnight.
    const timer = window.setInterval(onVisible, 60_000);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.removeEventListener(AGENDA_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const today = feed?.today || localDay();
  const tasks = useMemo(() => (feed?.tasks ?? [])
    .filter((task) => task.status === "open" && dueDay(task) !== null && dueDay(task)! <= today)
    .sort((a, b) => dueDay(a)!.localeCompare(dueDay(b)!) || a.priority - b.priority
      || (a.scheduledStartAt ?? "").localeCompare(b.scheduledStartAt ?? "") || a.sortOrder - b.sortOrder),
  [feed, today]);

  /** 最近一段没学完的对话或支线，只放一条；更多的在侧栏里 */
  const resume = useMemo(() => {
    const items = new Map<string, { id: string; title: string; context: string; updatedAt: string }>();
    for (const conversation of props.conversations) {
      if (conversation.title === "初识引导 · 定制你的学习画像") continue;
      if (conversation.kind !== "chat" && !(conversation.kind === "thread" && conversation.threadStatus === "open")) continue;
      items.set(conversation.id, {
        id: conversation.id, title: conversation.title, updatedAt: conversation.updatedAt,
        context: conversation.kind === "thread" ? tx("进行中支线") : tx("最近对话"),
      });
    }
    if (!failed) for (const thread of feed?.threads ?? []) {
      items.set(thread.threadId, {
        id: thread.threadId, title: thread.title, context: thread.subjectName, updatedAt: thread.updatedAt,
      });
    }
    return [...items.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  }, [props.conversations, feed, failed, tx]);

  const complete = async (task: AgendaTask) => {
    if (pendingIds.current.has(task.id)) return;
    pendingIds.current.add(task.id);
    setPending(new Set(pendingIds.current));
    setCompletionError("");
    try {
      await agendaApi.updateTask(task.id, { status: "done" });
      // Invalidate any older feed response before removing the completed row.
      ++requestId.current;
      setFeed((current) => current && { ...current, tasks: current.tasks.filter((item) => item.id !== task.id) });
      window.dispatchEvent(new CustomEvent(AGENDA_CHANGED_EVENT));
    } catch {
      setCompletionError("没能完成这项任务，请再试一次。");
    } finally {
      pendingIds.current.delete(task.id);
      setPending(new Set(pendingIds.current));
    }
  };

  const openAgenda = () => window.dispatchEvent(new CustomEvent("knowgap:open-agenda"));

  return (
    <section className={styles.panel} aria-labelledby="today-title">
      <header className={styles.header}>
        <h2 id="today-title">{tx("今天")}</h2>
        <span className={styles.date}>{today.slice(5).replace("-", " / ")}</span>
        {!loading && !failed && tasks.length > 0 && <span className={styles.count}>{tasks.length}</span>}
        <button type="button" className={cx(styles.link, styles.agendaLink)} onClick={openAgenda}>{tx("打开日程")} <ChevronRight size={13} aria-hidden /></button>
      </header>

      {!failed && (
        <>
          <div aria-busy={loading}>
            {loading ? <div className={styles.loading} role="status">{tx("正在整理今天的安排…")}</div> : tasks.length > 0 ? (
              <ul className={styles.tasks}>
                {tasks.slice(0, 5).map((task) => (
                  <li key={task.id} className={styles.task}>
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={pending.has(task.id)}
                      disabled={pending.has(task.id)}
                      aria-label={tx("完成：{title}", { title: task.title })}
                      onChange={() => void complete(task)}
                    />
                    <div className={styles.taskBody}>
                      <span className={styles.taskTitle}>{task.title}</span>
                      <span className={styles.taskMeta}>
                        {dueDay(task)! < today ? <span className={styles.overdue}>{tx("逾期 · {date}", { date: dueDay(task)?.slice(5) ?? "" })}</span>
                          : <span>{task.scheduledStartAt?.slice(11, 16) || tx("今天")}</span>}
                        {task.durationMinutes != null && <span>{tx("{minutes} 分钟", { minutes: task.durationMinutes })}</span>}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
            {completionError && <p role="alert" className={styles.error}>{tx(completionError)}</p>}
          </div>

          {!loading && tasks.length === 0 && (
            <div className={styles.empty}>
              <p>{tx("今天还没有待办。")}</p>
              <button type="button" className={styles.plan} onClick={props.onPlanReview}>{tx("让 AI 帮我排这周的复习")} <ArrowRight size={14} aria-hidden /></button>
            </div>
          )}
        </>
      )}

      {failed && <p className={styles.hint}>{tx("今天的安排没读出来，稍后会自动重试。")}</p>}

      {resume && (
        <button type="button" className={styles.continueButton} onClick={() => props.onOpenConversation(resume.id)}>
          <span className={styles.resumeLabel}>{tx("接着上次")}</span>
          <span className={styles.continueTitle}>{resume.title}</span>
          <span className={styles.context}>{resume.context}</span>
          <ChevronRight size={14} aria-hidden />
        </button>
      )}
    </section>
  );
}
