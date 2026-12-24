"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Lightbulb } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { DatePicker } from "@/components/agenda/DatePicker";
import { AGENDA_CHANGED_EVENT } from "@/lib/agenda/types";
import { formatYmd } from "@/lib/agenda/quickAdd";
import { toApiError } from "@/lib/api/errors";
import { errorText } from "@/lib/i18n/errors";
import { chatApi } from "@/lib/chat/api";
import type { StudySuggestion, StudySuggestionReason } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { localeOf } from "@/lib/i18n";
import agendaStyles from "./AgendaToolCard.module.css";
import reviewStyles from "./ReviewProposalCard.module.css";
import styles from "./StudySuggestionsCard.module.css";

const REASON_LABELS: Record<StudySuggestionReason, string> = {
  repeated_misconception: "反复出现误区",
  misconception: "有未解决误区",
  quiz_wrong: "最近微测答错",
  low_mastery: "掌握度偏低",
  deadline_soon: "临近截止日",
};

function evidenceLabel(kind: string): string {
  if (kind === "quote") return "原话";
  if (kind === "quiz") return "微测";
  if (kind === "inferred") return "AI 推断";
  return "依据";
}

function formatEvidenceDate(value: string, formatter: Intl.DateTimeFormat): string {
  if (!value) return "";
  const time = Date.parse(value);
  return Number.isFinite(time) ? formatter.format(new Date(time)) : "";
}

export interface StudySuggestionsCardProps {
  conversationId: string;
  messageId: string;
  suggestions: StudySuggestion[];
  disabled?: boolean;
  onReview?: (suggestion: StudySuggestion) => void;
  onSuggestionsChange?: (conversationId: string, messageId: string, next: StudySuggestion[]) => void;
}

export function StudySuggestionsCard({
  conversationId,
  messageId,
  suggestions,
  disabled = false,
  onReview,
  onSuggestionsChange,
}: StudySuggestionsCardProps) {
  const { lang, t, tx } = useI18n();
  const scope = `${conversationId}:${messageId}`;
  const today = formatYmd(new Date());
  const mountedRef = useRef(true);
  const scopeRef = useRef(scope);
  const inFlightRef = useRef<Set<string>>(new Set());
  scopeRef.current = scope;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Fresh data from the parent always wins; this only covers the time until the parent has it.
  const suggestionsRef = useRef(suggestions);
  suggestionsRef.current = suggestions;
  const [local, setLocal] = useState({ source: suggestions, items: suggestions });
  const [dates, setDates] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const items = local.source === suggestions ? local.items : suggestions;
  if (!items.length) return null;

  const dateFormatter = new Intl.DateTimeFormat(localeOf(lang), { month: "short", day: "numeric" });

  const schedule = async (item: StudySuggestion) => {
    const key = `${scope}:${item.id}`;
    if (disabled || item.taskId || inFlightRef.current.has(key)) return;
    const requestScope = scope;
    const scheduledDate = dates[key] ?? today;
    inFlightRef.current.add(key);
    setSaving((current) => ({ ...current, [key]: true }));
    setErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    try {
      const updated = await chatApi.scheduleStudySuggestion(conversationId, messageId, item.id, scheduledDate);
      if (mountedRef.current && scopeRef.current === requestScope) {
        const taskId = updated.find((entry) => entry.id === item.id)?.taskId ?? null;
        setLocal((current) => {
          const source = suggestionsRef.current;
          const base = current.source === source ? current.items : source;
          return { source, items: base.map((entry) => (entry.id === item.id ? { ...entry, taskId } : entry)) };
        });
      }
      // The conversation cache must learn about it even when this card is already gone.
      onSuggestionsChange?.(conversationId, messageId, updated);
      window.dispatchEvent(new Event(AGENDA_CHANGED_EVENT));
    } catch (error) {
      if (mountedRef.current && scopeRef.current === requestScope) {
        setErrors((current) => ({ ...current, [key]: errorText(toApiError(error), t, lang) }));
      }
    } finally {
      inFlightRef.current.delete(key);
      if (mountedRef.current && scopeRef.current === requestScope) {
        setSaving((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      }
    }
  };

  return (
    <section className={agendaStyles.card} aria-label={tx("学习建议")}>
      <div className={agendaStyles.head}>
        <Lightbulb size={15} className={styles.headIcon} aria-hidden />
        <span>{tx("学习建议")}</span>
      </div>
      <ul className={cx(reviewStyles.items, styles.items)}>
        {items.map((item) => {
          const key = `${scope}:${item.id}`;
          const busy = Boolean(saving[key]);
          const error = errors[key];
          const chosenDate = dates[key] ?? today;
          const reasonLabels = item.reasons
            .filter((reason) => Object.prototype.hasOwnProperty.call(REASON_LABELS, reason))
            .map((reason) => tx(REASON_LABELS[reason]));

          return (
            <li key={item.id} className={styles.item}>
              <div className={reviewStyles.detail}>
                <div className={styles.titleRow}>
                  <strong className={styles.topic}>{item.topic}</strong>
                  <span className={styles.space}>{item.subjectName || tx("通用")}</span>
                  {item.minutes > 0 && (
                    <span className={agendaStyles.when}>{tx("约 {count} 分钟", { count: item.minutes })}</span>
                  )}
                </div>
                {reasonLabels.length > 0 && (
                  <p className={styles.reasons}>
                    {reasonLabels.map((label, idx) => (
                      <span key={`${label}-${idx}`} className={styles.reasonTag}>{label}</span>
                    ))}
                  </p>
                )}
                {item.advice && <p className={reviewStyles.reason}>{item.advice}</p>}
                {item.evidence.length > 0 && (
                  <details className={styles.evidence}>
                    <summary>
                      <ChevronRight size={12} className={styles.chevron} aria-hidden />
                      <span>{tx("查看依据（{count}）", { count: item.evidence.length })}</span>
                    </summary>
                    <ul className={styles.evidenceList}>
                      {item.evidence.map((entry, idx) => {
                        const dateText = formatEvidenceDate(entry.createdAt, dateFormatter);
                        return (
                          <li key={idx}>
                            <span className={styles.evidenceKind}>{tx(evidenceLabel(entry.kind))}</span>
                            <span className={styles.evidenceText}>{entry.text}</span>
                            {dateText && <time dateTime={entry.createdAt} className={agendaStyles.when}>{dateText}</time>}
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                )}
              </div>

              <div className={styles.footer}>
                <div className={styles.controls}>
                  {item.taskId ? (
                    <span className={styles.scheduled} role="status">
                      <Check size={13} aria-hidden />
                      {tx("已加入日程")}
                    </span>
                  ) : (
                    <>
                      <div className={styles.dateSlot}>
                        <DatePicker
                          value={chosenDate}
                          today={today}
                          minDate={today}
                          allowClear={false}
                          disabled={disabled || busy}
                          ariaLabel={tx("为「{topic}」选择日程日期", { topic: item.topic })}
                          onChange={(next) => {
                            setDates((current) => ({ ...current, [key]: next ?? today }));
                          }}
                        />
                      </div>
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        disabled={disabled || busy}
                        aria-busy={busy || undefined}
                        onClick={() => void schedule(item)}
                      >
                        {busy ? t("common.processing") : tx("加入日程")}
                      </button>
                    </>
                  )}
                  {onReview && (
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={disabled}
                      onClick={() => onReview(item)}
                    >
                      {tx("去复习")}
                    </button>
                  )}
                </div>
                {error && (
                  <p className={reviewStyles.missed} role="alert">{error}</p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
