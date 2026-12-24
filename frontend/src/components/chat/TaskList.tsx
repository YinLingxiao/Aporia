"use client";

import { useId, useState } from "react";
import { Check, ChevronDown, Minus } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import type { TaskList as Tasks, TaskStep } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import styles from "./TaskList.module.css";

function StepIcon({ status, live }: { status: TaskStep["status"]; live: boolean }) {
  if (status === "completed") return <span className={cx(styles.icon, styles.done)} aria-hidden><Check size={10} strokeWidth={3} /></span>;
  if (status === "skipped") return <span className={styles.icon} aria-hidden><Minus size={12} /></span>;
  if (status === "in_progress") return <span className={cx(styles.icon, styles.active, live && styles.spin)} aria-hidden />;
  return <span className={cx(styles.icon, styles.pending)} aria-hidden />;
}

/** AI 这次回复正在做的几件事。做事时逐条打勾；以后翻看历史时收成一行，点开再看。 */
export function TaskList({ tasks, live }: { tasks: Tasks; live: boolean }) {
  const { t } = useI18n();
  const listId = useId();
  // 刚做完时不自动收起，免得正文突然往上跳
  const [open, setOpen] = useState(live);
  const done = tasks.steps.filter((step) => step.status === "completed").length;
  const total = tasks.steps.length;
  const label = done === total ? t("tasks.allDone", { total }) : t("tasks.progress", { done, total });

  return (
    <section className={styles.tasks} aria-label={t("tasks.title")}>
      {live ? (tasks.intro && <p className={styles.intro}>{tasks.intro}</p>) : (
        <button type="button" className={styles.toggle} aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
          <span>{open && tasks.intro ? tasks.intro : label}</span>
          <ChevronDown size={14} className={cx(styles.chevron, open && styles.chevronOpen)} aria-hidden />
        </button>
      )}
      <span className="sr-only" role="status">{live ? label : ""}</span>
      {(live || open) && (
        <ol id={listId} className={styles.list}>
          {tasks.steps.map((step, index) => (
            <li key={index} className={styles.step} data-status={step.status} aria-current={live && step.status === "in_progress" ? "step" : undefined}>
              <StepIcon status={step.status} live={live} />
              <span>
                {step.title}
                <span className="sr-only">{`（${t(`tasks.status.${step.status === "in_progress" && !live ? "stopped" : step.status}`)}）`}</span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
