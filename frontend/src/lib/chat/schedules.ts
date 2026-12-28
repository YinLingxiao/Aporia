/** 定时任务：到了时间，助理自己看一遍、说几句。 */
import { request } from "@/lib/api/http-client";
import { API_BASE_URL } from "@/lib/config";
import { localeOf, type Language, type TranslatePhrase } from "@/lib/i18n";

export type ScheduleRepeat = "once" | "daily" | "weekly";
export type RunState = "pending" | "running" | "done" | "silent" | "failed" | "missed" | "stopped";

export interface ScheduleRun {
  id: string;
  state: RunState;
  /** 电脑本地时间 YYYY-MM-DDTHH:MM */
  plannedAt: string;
  finishedAt: string | null;
  error: string | null;
  seen: boolean;
  excerpt: string;
}

export interface ScheduleFields {
  title: string;
  task: string;
  repeat: ScheduleRepeat;
  time: string;
  date: string | null;
  /** 1 是周一，7 是周日 */
  weekdays: number[];
}

export interface Schedule extends ScheduleFields {
  id: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRun: ScheduleRun | null;
}

/** 任务变了（助理在聊天里建的、改的），列表要重新取 */
export const SCHEDULES_CHANGED_EVENT = "knowgap:schedules-changed";
/** 打开某个任务的编辑窗口；detail.id */
export const OPEN_SCHEDULE_EVENT = "knowgap:open-schedule";
export const SCHEDULE_TOOLS = new Set(["schedule_list", "schedule_create", "schedule_update"]);

/* eslint-disable @typescript-eslint/no-explicit-any -- wire payloads are mapped field by field below */
type Wire = any;

export function mapSchedule(data: Wire): Schedule {
  const run = data.last_run;
  return {
    id: String(data.id), title: String(data.title ?? ""), task: String(data.task ?? ""),
    repeat: data.repeat, time: String(data.time ?? ""), date: data.date ?? null,
    weekdays: Array.isArray(data.weekdays) ? data.weekdays.map(Number) : [],
    enabled: Boolean(data.enabled), nextRunAt: data.next_run_at ?? null,
    lastRun: run ? {
      id: String(run.id), state: run.state, plannedAt: String(run.planned_at ?? ""), finishedAt: run.finished_at ?? null,
      error: run.error ?? null, seen: Boolean(run.seen), excerpt: String(run.excerpt ?? ""),
    } : null,
  };
}

const root = API_BASE_URL;
const path = (id: string) => `/api/schedules/${encodeURIComponent(id)}`;

export const schedulesApi = {
  async list(): Promise<Schedule[]> {
    return (await request<Wire[]>(root, "/api/schedules", { cache: "no-store" })).map(mapSchedule);
  },
  async create(fields: ScheduleFields): Promise<Schedule> {
    return mapSchedule(await request<Wire>(root, "/api/schedules", { method: "POST", body: JSON.stringify(fields) }));
  },
  async update(id: string, changes: Partial<ScheduleFields> & { enabled?: boolean }): Promise<Schedule> {
    return mapSchedule(await request<Wire>(root, path(id), { method: "PATCH", body: JSON.stringify(changes) }));
  },
  async remove(id: string): Promise<void> {
    await request(root, path(id), { method: "DELETE" });
  },
  async run(id: string): Promise<Schedule> {
    return mapSchedule(await request<Wire>(root, `${path(id)}/run`, { method: "POST" }));
  },
  async seen(): Promise<void> {
    await request(root, "/api/schedules/seen", { method: "POST" });
  },
};

const pad = (value: number) => String(value).padStart(2, "0");
export const ymd = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

const DAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"];

function dayText(day: string, tx: TranslatePhrase, lang: Language, now: Date): string {
  if (day === ymd(now)) return tx("今天");
  if (day === ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))) return tx("明天");
  return new Date(`${day}T00:00`).toLocaleDateString(localeOf(lang), { month: "short", day: "numeric" });
}

/** 什么时候跑：每天 08:00 / 每周一、三 20:00 / 明天 08:00 */
export function scheduleWhen(
  item: Pick<ScheduleFields, "repeat" | "time" | "date" | "weekdays">, tx: TranslatePhrase, lang: Language, now = new Date(),
): string {
  if (item.repeat === "once") return `${item.date ? dayText(item.date, tx, lang, now) : ""} ${item.time}`.trim();
  if (item.repeat === "daily" || item.weekdays.length === 7) return tx("每天 {time}", { time: item.time });
  const days = item.weekdays.map((day) => (lang === "zh" ? DAY_NAMES[day - 1] : tx(`周${DAY_NAMES[day - 1]}`)));
  return tx("每周{days} {time}", { days: days.join(lang === "zh" ? "、" : ", "), time: item.time });
}

export const isUnread = (item: Schedule) =>
  Boolean(item.lastRun && !item.lastRun.seen && (item.lastRun.state === "done" || item.lastRun.state === "failed"));

/** 在等、在跑：界面要勤快点看 */
export const isBusy = (item: Schedule) =>
  item.lastRun?.state === "running" || (item.lastRun?.state === "pending" && !item.lastRun.error);

/** 列表里名字下面那一行；warn 表示要留意 */
export function scheduleStatus(
  item: Schedule, tx: TranslatePhrase, lang: Language, now = new Date(),
): { text: string; warn: boolean } {
  const when = scheduleWhen(item, tx, lang, now);
  const state = item.lastRun?.state;
  const plain = (text: string) => ({ text, warn: false });
  if (state === "running") return plain(tx("正在看…"));
  if (state === "pending") return plain(item.lastRun?.error ? tx("没连上，过会儿再试") : tx("等着开始…"));
  if (!item.enabled) return plain(tx("已停 · {when}", { when }));
  if (state === "failed") return { text: tx("上次没跑成 · {when}", { when }), warn: true };
  if (state === "missed") return plain(tx("错过了一次 · {when}", { when }));
  if (!item.nextRunAt) return plain(tx("已结束 · {when}", { when }));
  return plain(when);
}

/** 编辑窗口里说清上次的情况；一切正常就不说 */
export function lastRunNote(item: Schedule, tx: TranslatePhrase, lang: Language, now = new Date()): string | null {
  const run = item.lastRun;
  if (!run) return null;
  const at = `${dayText(run.plannedAt.slice(0, 10), tx, lang, now)} ${run.plannedAt.slice(11)}`;
  if (run.error) return tx("{at} 没跑成：{reason}", { at, reason: run.error });
  if (run.state === "missed") return tx("{at} 那次错过了，当天没能运行。", { at });
  if (run.state === "silent") return tx("{at} 看过了，没什么要说的。", { at });
  if (run.state === "stopped") return tx("{at} 那次被停下了。", { at });
  return null;
}

/** 还没有任务时给的几个例子，点了直接填好 */
export const SCHEDULE_EXAMPLES: ScheduleFields[] = [
  { title: "早上看今天", task: "看看我今天的日程和快截止的事，说说先做哪一件、为什么。", repeat: "daily", time: "08:00", date: null, weekdays: [] },
  { title: "晚上看明天", task: "看看我明天的安排，提醒我要提前准备什么。明天没安排就别说。", repeat: "daily", time: "21:30", date: null, weekdays: [] },
  { title: "周日总结", task: "总结我这周各个学习空间学了什么、还有什么没弄懂，说说下周先补哪一块。", repeat: "weekly", time: "20:00", date: null, weekdays: [7] },
];
