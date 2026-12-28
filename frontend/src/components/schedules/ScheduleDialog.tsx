"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { DatePicker } from "@/components/agenda/DatePicker";
import dialog from "@/components/chat/CreateSpaceDialog.module.css";
import { toApiError } from "@/lib/api/errors";
import { lastRunNote, ymd, type Schedule, type ScheduleFields, type ScheduleRepeat } from "@/lib/chat/schedules";
import { cx } from "@/lib/cx";
import { errorText } from "@/lib/i18n/errors";
import styles from "./Schedules.module.css";

const REPEATS: { value: ScheduleRepeat; label: string }[] = [
  { value: "daily", label: "每天" }, { value: "weekly", label: "每周" }, { value: "once", label: "只一次" },
];
const DAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

/** 新任务默认明早八点、每天 */
export function blankSchedule(now = new Date()): ScheduleFields {
  return {
    title: "", task: "", repeat: "daily", time: "08:00",
    date: ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)), weekdays: [],
  };
}

interface ScheduleDialogProps {
  /** 正在改的任务；新建时没有 */
  item: Schedule | null;
  initial: ScheduleFields;
  leaving?: boolean;
  onClose: () => void;
  /** 失败时抛出，原因显示在窗口里 */
  onSave: (fields: ScheduleFields) => Promise<void>;
  onDelete: (() => Promise<void>) | null;
  /** 桌面端才有：去打开“开机启动” */
  onOpenStartup?: () => void;
}

export function ScheduleDialog({ item, initial, leaving = false, onClose, onSave, onDelete, onOpenStartup }: ScheduleDialogProps) {
  const { lang, t, tx } = useI18n();
  const [fields, setFields] = useState<ScheduleFields>(() => ({ ...initial, date: initial.date ?? blankSchedule().date }));
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  // 点空白处也能关，但写了一半的先问一句
  const [asking, setAsking] = useState<"leave" | "delete" | null>(null);
  const taskRef = useRef<HTMLTextAreaElement>(null);
  const touched = useRef(false);

  const patch = (next: Partial<ScheduleFields>) => {
    touched.current = true;
    setAsking(null);
    setError("");
    setFields((current) => ({ ...current, ...next }));
  };
  const leave = useCallback(() => {
    if (working) return;
    if (touched.current) setAsking("leave");
    else onClose();
  }, [onClose, working]);

  useEffect(() => {
    if (!item) taskRef.current?.focus();
  }, [item]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) leave();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [leave]);

  const attempt = async (action: () => Promise<void>) => {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      await action();
      onClose();
    } catch (reason) {
      setError(errorText(toApiError(reason), t, lang));
      setAsking(null);
    } finally {
      setWorking(false);
    }
  };
  const ready = Boolean(fields.task.trim() && fields.time && (fields.repeat !== "weekly" || fields.weekdays.length));
  const save = () => attempt(() => onSave({ ...fields, title: fields.title.trim(), task: fields.task.trim() }));
  const note = item ? lastRunNote(item, tx, lang) : null;

  return (
    <div className={dialog.backdrop} onMouseDown={leave} data-leaving={leaving || undefined} inert={leaving}>
      <div
        className={dialog.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="schedule-dialog-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className={dialog.head}>
          <h2 id="schedule-dialog-title">{tx(item ? "定时任务" : "新建定时任务")}</h2>
          <button type="button" className={dialog.close} onClick={leave} aria-label={t("common.close")}><X size={16} /></button>
        </header>

        {note && <p className={styles.note}>{note}</p>}

        <label className={dialog.field}>
          <span className={dialog.label}>{tx("到点做什么")}</span>
          <textarea
            ref={taskRef}
            value={fields.task}
            maxLength={2000}
            rows={3}
            placeholder={tx("比如：看看我今天的日程，说说先做哪一件")}
            onChange={(event) => patch({ task: event.target.value })}
          />
        </label>

        <label className={dialog.field}>
          <span className={dialog.label}>{tx("名称")} <small className={dialog.optional}>{t("common.optional")}</small></span>
          <span className={cx(dialog.nameRow, styles.nameRow)}>
            <input value={fields.title} maxLength={40} onChange={(event) => patch({ title: event.target.value })} />
          </span>
        </label>

        <div className={dialog.field} role="group" aria-labelledby="schedule-when">
          <span id="schedule-when" className={dialog.label}>{tx("什么时候")}</span>
          <div className={styles.when}>
            <div className={styles.repeats}>
              {REPEATS.map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  className={cx(styles.repeat, fields.repeat === value && styles.chosen)}
                  aria-pressed={fields.repeat === value}
                  onClick={() => patch({ repeat: value })}
                >
                  {tx(label)}
                </button>
              ))}
            </div>
            {fields.repeat === "once" && (
              <DatePicker value={fields.date} allowClear={false} minDate={ymd(new Date())} ariaLabel={tx("哪一天")}
                onChange={(date) => patch({ date })} />
            )}
            <input type="time" className={styles.time} value={fields.time} aria-label={tx("几点")}
              onChange={(event) => patch({ time: event.target.value })} />
          </div>
          {fields.repeat === "weekly" && (
            <div className={styles.days} role="group" aria-label={tx("每周哪几天")}>
              {DAYS.map((label, index) => {
                const day = index + 1;
                const on = fields.weekdays.includes(day);
                return (
                  <button
                    key={label}
                    type="button"
                    className={cx(styles.day, on && styles.chosen)}
                    aria-pressed={on}
                    aria-label={tx(label)}
                    onClick={() => patch({ weekdays: on ? fields.weekdays.filter((value) => value !== day) : [...fields.weekdays, day].sort() })}
                  >
                    {lang === "zh" ? label.slice(1) : tx(label)}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <p className={styles.hint}>
          {tx("助理到点只看、只说，不会改你的日程。Aporia 开着或缩在托盘里才会运行；当天错过的，打开后补上。")}
          {onOpenStartup && <button type="button" className={styles.link} onClick={onOpenStartup}>{tx("设置开机启动")}</button>}
        </p>

        {error && <p className={dialog.fileRejected} role="alert">{error}</p>}

        {asking ? (
          <footer className={cx(dialog.actions, styles.asking)} role="group">
            <span>{tx(asking === "leave" ? "改动还没保存。" : "删掉这个定时任务？说过的话会留在聊天里。")}</span>
            <button type="button" className={dialog.cancelBtn} autoFocus
              onClick={() => (asking === "leave" ? onClose() : setAsking(null))} disabled={working}>
              {asking === "leave" ? tx("不保存") : t("common.cancel")}
            </button>
            {asking === "leave" ? (
              <button type="button" className={dialog.submitBtn} onClick={() => void save()} disabled={!ready || working}>{t("common.save")}</button>
            ) : (
              <button type="button" className={cx(dialog.submitBtn, styles.danger)} onClick={() => void attempt(onDelete!)} disabled={working}>
                {t("common.delete")}
              </button>
            )}
          </footer>
        ) : (
          <footer className={dialog.actions}>
            {onDelete && <button type="button" className={styles.remove} onClick={() => setAsking("delete")}>{t("common.delete")}</button>}
            <button type="button" className={dialog.cancelBtn} onClick={onClose} disabled={working}>{t("common.cancel")}</button>
            <button type="button" className={dialog.submitBtn} onClick={() => void save()} disabled={!ready || working}>
              {working ? t("common.processing") : item ? t("common.save") : t("common.create")}
            </button>
          </footer>
        )}
      </div>
    </div>
  );
}
