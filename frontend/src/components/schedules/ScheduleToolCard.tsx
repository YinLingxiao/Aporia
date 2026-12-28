"use client";

import { AlarmClock, CircleAlert } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import styles from "@/components/chat/AgendaToolCard.module.css";
import { OPEN_SCHEDULE_EVENT, scheduleWhen, type ScheduleFields } from "@/lib/chat/schedules";
import type { ToolCallView } from "@/lib/chat/types";

type Saved = ScheduleFields & { schedule_id: string; state: string };

function savedOf(call: ToolCallView): Saved | null {
  try {
    const data = JSON.parse(call.output) as { created?: Saved; updated?: Saved };
    const item = data.created ?? data.updated;
    return item?.schedule_id && item.time ? { ...item, weekdays: item.weekdays ?? [], date: item.date ?? null } : null;
  } catch {
    return null;
  }
}

/** 助理在聊天里建好或改好一个定时任务后，回复里的小卡片 */
export function ScheduleToolCard({ call }: { call: ToolCallView }) {
  const { lang, tx } = useI18n();
  if (call.name === "schedule_list" || !call.output) return null;
  const item = call.ok ? savedOf(call) : null;
  if (!item) {
    return (
      <div className={styles.card} role="status">
        <div className={styles.head}><CircleAlert size={14} className={styles.warn} aria-hidden /><span>{tx("没能保存定时任务")}</span></div>
        <p className={styles.error}>{call.output}</p>
      </div>
    );
  }
  const heading = item.state === "停着" ? "定时任务已停下" : call.name === "schedule_create" ? "已建好定时任务" : "已改好定时任务";
  return (
    <div className={styles.card}>
      <div className={styles.head}>
        <AlarmClock size={14} aria-hidden />
        <span>{tx(heading)}</span>
        <button type="button" className={styles.link}
          onClick={() => window.dispatchEvent(new CustomEvent(OPEN_SCHEDULE_EVENT, { detail: { id: item.schedule_id } }))}>
          {tx("查看")}
        </button>
      </div>
      <ul className={styles.list}>
        <li><span className={styles.title}>{item.title}</span><span className={styles.when}>{scheduleWhen(item, tx, lang)}</span></li>
      </ul>
    </div>
  );
}
