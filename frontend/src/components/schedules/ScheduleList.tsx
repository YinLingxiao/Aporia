"use client";

import { CirclePause, Play, Plus, RotateCw } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { SCHEDULE_EXAMPLES, isUnread, scheduleStatus, scheduleWhen, type Schedule, type ScheduleFields } from "@/lib/chat/schedules";
import { cx } from "@/lib/cx";
import styles from "./Schedules.module.css";

interface ScheduleListProps {
  /** null 是还没取到 */
  items: Schedule[] | null;
  onOpen: (item: Schedule) => void;
  onExample: (fields: ScheduleFields) => void;
  onRun: (item: Schedule) => void;
  onToggle: (item: Schedule) => void;
}

/** 助理侧栏里的定时任务 */
export function ScheduleList({ items, onOpen, onExample, onRun, onToggle }: ScheduleListProps) {
  const { lang, tx } = useI18n();
  if (!items) return null;
  return (
    <section aria-labelledby="schedule-list-title">
      <h2 id="schedule-list-title" className={styles.heading}>
        <span>{tx("定时任务")}</span>
        {items.length > 0 && <span className={styles.count}>{items.length}</span>}
      </h2>
      {items.length === 0 ? (
        <>
          <p className={styles.intro}>{tx("到了你定的时间，助理会自己看一遍，把要紧的说给你。")}</p>
          <ul className={styles.list}>
            {SCHEDULE_EXAMPLES.map((example) => {
              const title = tx(example.title);
              return (
                <li key={example.title} className={styles.item}>
                  <button type="button" className={styles.open} onClick={() => onExample({ ...example, title, task: tx(example.task) })}>
                    <span className={styles.title}><Plus size={13} aria-hidden /><span>{title}</span></span>
                    <span className={styles.status}>{scheduleWhen(example, tx, lang)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <ul className={styles.list}>
          {items.map((item) => {
            const status = scheduleStatus(item, tx, lang);
            const ended = item.enabled && !item.nextRunAt;
            return (
              <li key={item.id} className={cx(styles.item, (!item.enabled || ended) && styles.off)}>
                <button type="button" className={styles.open} onClick={() => onOpen(item)} title={item.lastRun?.error ?? item.task}>
                  <span className={styles.title}>
                    <span>{item.title}</span>
                    {isUnread(item) && <span className={styles.dot} role="img" aria-label={tx("有新消息")} />}
                  </span>
                  <span className={cx(styles.status, status.warn && styles.warn)}>{status.text}</span>
                </button>
                <span className={styles.tools}>
                  {item.enabled && (
                    <button type="button" onClick={() => onRun(item)} aria-label={tx("现在运行「{title}」", { title: item.title })} title={tx("现在运行")}>
                      <Play size={13} aria-hidden />
                    </button>
                  )}
                  {!ended && (
                    <button
                      type="button"
                      onClick={() => onToggle(item)}
                      aria-label={tx(item.enabled ? "停下「{title}」" : "恢复「{title}」", { title: item.title })}
                      title={tx(item.enabled ? "先停着" : "恢复运行")}
                    >
                      {item.enabled ? <CirclePause size={14} aria-hidden /> : <RotateCw size={13} aria-hidden />}
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
