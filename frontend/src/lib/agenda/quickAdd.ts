/**
 * 快录解析器：把一行 zh-CN 输入拆成「标题 + 结构化字段 + 可取消的片段」。
 * 纯函数，不依赖运行环境；日期按 `now` 的本地时区计算，周以周一为一周的第一天。
 */
import type { TaskInput, TaskPriority } from "./types";
import type { TranslatePhrase } from "@/lib/i18n";

/** 没有传入翻译函数时按原文插值，保持纯函数与既有调用方的行为不变。 */
const raw: TranslatePhrase = (text, vars) =>
  vars ? text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match)) : text;

export type QuickAddChipKind = "date" | "time" | "duration" | "priority" | "deadline" | "subject" | "label";

export interface QuickAddSubject {
  id: string;
  name: string;
  color?: string;
}

export interface QuickAddToken {
  /** `${kind}:${raw}`，取消某个片段时用它做标识（文本前面被编辑后仍然有效） */
  key: string;
  kind: QuickAddChipKind;
  /** 输入框里的原文片段 */
  raw: string;
  start: number;
  end: number;
  /** Chip 上显示的文案 */
  label: string;
  /** subject 类 Chip 对应的空间 id */
  subjectId?: string;
  /** 提醒复用 time 类样式，避免破坏现有 QuickAdd 的 kind 映射。 */
  field?: "reminderMinutes";
}

export interface QuickAddFields {
  title: string;
  priority: TaskPriority;
  labels: string[];
  subjectId: string | null;
  scheduledDate: string | null;
  scheduledStartAt: string | null;
  durationMinutes: number | null;
  deadlineDate: string | null;
  reminderMinutes?: number | null;
}

export interface QuickAddResult {
  title: string;
  tokens: QuickAddToken[];
  fields: QuickAddFields;
}

const WEEK_CHARS = "一二三四五六日天";
const WEEK_LABELS = ["日", "一", "二", "三", "四", "五", "六"];
const RELATIVE_DAYS: Record<string, number> = {
  今天: 0, 今日: 0, 今早: 0, 今晚: 0,
  明天: 1, 明日: 1, 明早: 1, 明晚: 1,
  后天: 2,
  大后天: 3,
};
// 日期加时段的合写：既确定日期，也为紧随其后的钟点提供早/晚语境
const COMPOUND_DATE_PERIOD: Record<string, string> = {
  今早: "早", 今晚: "晚", 明早: "早", 明晚: "晚",
};
const compoundPeriod = (raw: string): string | undefined => COMPOUND_DATE_PERIOD[raw.replace(/上$/, "")];
const PRIORITY_WORD_MAP: Record<string, TaskPriority> = {
  高优先级: 2,
  高优: 2,
  中优先级: 3,
  低优先级: 4,
};
const PRIORITY_WORD_SRC = "高优先级|中优先级|低优先级|高优";
const MAX_LABELS = 10;
const MAX_LABEL_LENGTH = 20;

const DATE_SRC = [
  "\\d{4}-\\d{1,2}-\\d{1,2}",
  "\\d{1,2}月\\d{1,2}[日号]",
  "(?:下周|下星期|下礼拜|本周|这周|周|星期|礼拜)[一二三四五六日天]",
  // 「明晚上8点」里的「上」归日期；「今晚上课」不动
  "大后天|后天|明天|今天|明日|今日|(?:今晚|明晚|明早|今早)(?:上(?=\\s*\\d{1,2}\\s*[点:：]))?",
  "本周末|这周末|周末",
  "\\d{1,2}号",
].join("|");

const PERIOD_SRC = "凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|早|晚";
// 「半/整」必须紧跟「点」，并排除「半导体」「整理」这类词头，否则会把标题里的字吃掉
const HALF_OR_SHARP = "半(?![导年月天个小夜价])|整(?![理个体数合齐改顿洁])";
const CLOCK_SRC = `\\d{1,2}[:：]\\d{2}|\\d{1,2}\\s*点(?:(?:${HALF_OR_SHARP})|\\s*\\d{1,2}\\s*分(?!钟))?`;
const TIME_SRC = `(?:(${PERIOD_SRC})\\s*)?(?:(\\d{1,2})[:：](\\d{2})|(\\d{1,2})\\s*点(?:(${HALF_OR_SHARP})|\\s*(\\d{1,2})\\s*分(?!钟))?)`;
const TIME_SUFFIX_SRC = `(?:\\s*(?:${PERIOD_SRC})?\\s*(?:${CLOCK_SRC}))?`;
const DURATION_SRC =
  "(\\d+)\\s*个半小时|半个?小时|(\\d+(?:\\.\\d+)?)\\s*个?小时(?:\\s*(\\d{1,3})\\s*分钟)?|(\\d{1,3})\\s*(?:分钟|mins?)(?![A-Za-z])";
// 「第 3 点」「3 点建议」「复习 2 点内容」里的「点」是条目量词，不是时刻
const POINT_BEFORE_RE = /(?:第|这|以下|以上|如下|下列|上述|共)\s*$/;
const POINT_AFTER_RE = /^\s*(?:建议|意见|内容|要点|问题|注意事项|心得|体会|收获|技巧|方法|原则|要求|区别|差异|原因|理由|思路|规律|结论|特征|特点|优势|缺点|不足|反思|感悟|发现|提示|补充|反馈|细节|经验|教训|想法|疑问|困惑|错误|误区|观点|因素|方面|维度|例子|案例)/;

const pad = (value: number) => String(value).padStart(2, "0");

export function formatYmd(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function validYmd(year: number, month: number, day: number): boolean {
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

/** 周一为 0，周日为 6 */
function mondayIndex(date: Date): number {
  return (date.getDay() + 6) % 7;
}

function resolveDate(raw: string, today: Date): Date | null {
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (match) {
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    return validYmd(year, month, day) ? new Date(year, month - 1, day) : null;
  }

  match = /^(\d{1,2})月(\d{1,2})[日号]$/.exec(raw);
  if (match) {
    const [month, day] = [Number(match[1]), Number(match[2])];
    const year = today.getFullYear();
    if (!validYmd(year, month, day)) return null;
    const candidate = new Date(year, month - 1, day);
    if (candidate >= today) return candidate;
    return validYmd(year + 1, month, day) ? new Date(year + 1, month - 1, day) : null;
  }

  match = /^(下周|下星期|下礼拜|本周|这周|周|星期|礼拜)([一二三四五六日天])$/.exec(raw);
  if (match) {
    const index = WEEK_CHARS.indexOf(match[2]);
    const target = index === 7 ? 6 : index;
    const todayIndex = mondayIndex(today);
    if (match[1].startsWith("下")) return addDays(today, 7 - todayIndex + target);
    if (match[1] === "本周" || match[1] === "这周") return addDays(today, target - todayIndex);
    return addDays(today, (target - todayIndex + 7) % 7);
  }

  const relative = RELATIVE_DAYS[raw.replace(/上$/, "")];
  if (relative !== undefined) return addDays(today, relative);
  if (/^(本周末|这周末|周末)$/.test(raw)) return addDays(today, Math.max(0, 5 - mondayIndex(today)));

  match = /^(\d{1,2})号$/.exec(raw);
  if (match) {
    const day = Number(match[1]);
    for (let offset = 0; offset <= 12; offset += 1) {
      const base = new Date(today.getFullYear(), today.getMonth() + offset, 1);
      if (!validYmd(base.getFullYear(), base.getMonth() + 1, day)) continue;
      const candidate = new Date(base.getFullYear(), base.getMonth(), day);
      if (candidate >= today) return candidate;
    }
  }
  return null;
}

function resolveTime(
  raw: string,
  fallbackPeriod = "",
): { hour: number; minute: number; hasPeriod: boolean; isBareClock: boolean } | null {
  const match = new RegExp(`^${TIME_SRC}$`).exec(raw);
  if (!match) return null;
  const explicitPeriod = match[1] ?? "";
  const period = explicitPeriod || fallbackPeriod;
  let hour: number;
  let minute: number;
  let isBareClock = false;
  if (match[2] !== undefined) {
    hour = Number(match[2]);
    minute = Number(match[3]);
  } else {
    hour = Number(match[4]);
    minute = match[5] === "半" ? 30 : match[6] !== undefined ? Number(match[6]) : 0;
    isBareClock = !explicitPeriod && match[5] === undefined && match[6] === undefined;
  }
  if (minute > 59) return null;

  if (period === "凌晨") {
    if (hour === 12) hour = 0;
  } else if (period === "中午") {
    if (hour >= 1 && hour <= 4) hour += 12;
  } else if (period === "下午" || period === "傍晚" || period === "晚上" || period === "夜里" || period === "晚") {
    if (hour === 12 && period !== "下午") return null;
    if (hour < 12) hour += 12;
  }
  return hour <= 23 ? { hour, minute, hasPeriod: Boolean(explicitPeriod), isBareClock } : null;
}

function resolveDuration(raw: string): number | null {
  let match = /^(\d+)\s*个半小时$/.exec(raw);
  let minutes: number;
  if (match) {
    minutes = Number(match[1]) * 60 + 30;
  } else if (/^半个?小时$/.test(raw)) {
    minutes = 30;
  } else if ((match = /^(\d+(?:\.\d+)?)\s*个?小时(?:\s*(\d{1,3})\s*分钟)?$/.exec(raw))) {
    minutes = Math.round(Number(match[1]) * 60) + (match[2] ? Number(match[2]) : 0);
  } else if ((match = /^(\d{1,3})\s*(?:分钟|mins?)$/.exec(raw))) {
    minutes = Number(match[1]);
  } else {
    return null;
  }
  return Number.isInteger(minutes) && minutes >= 5 && minutes <= 720 ? minutes : null;
}

function dateLabel(date: Date, today: Date, tx: TranslatePhrase = raw): string {
  const diff = Math.round((date.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return tx("今天");
  if (diff === 1) return tx("明天");
  return tx("{month}月{day}日 {weekday}", {
    month: date.getMonth() + 1,
    day: date.getDate(),
    weekday: tx(`周${WEEK_LABELS[date.getDay()]}`),
  });
}

function durationLabel(minutes: number, tx: TranslatePhrase = raw): string {
  if (minutes < 60) return tx("{minutes} 分钟", { minutes });
  const rest = minutes % 60;
  return rest
    ? tx("{hours} 小时 {minutes} 分钟", { hours: Math.floor(minutes / 60), minutes: rest })
    : tx("{hours} 小时", { hours: minutes / 60 });
}

interface Match {
  raw: string;
  start: number;
  end: number;
}

function matchesOf(sources: string[], flags: string, text: string): Match[] {
  const found: Match[] = [];
  for (const source of sources) {
    const pattern = new RegExp(source, flags.includes("g") ? flags : `${flags}g`);
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
      if (!match[0]) {
        pattern.lastIndex += 1;
        continue;
      }
      found.push({ raw: match[0], start: match.index, end: match.index + match[0].length });
    }
  }
  return found.sort((a, b) => a.start - b.start || b.end - a.end);
}

const isDigit = (char: string) => /[0-9]/.test(char);
const isAscii = (char: string) => /[A-Za-z0-9]/.test(char);

/**
 * 解析快录文本。
 * @param ignored 被用户取消的片段（`QuickAddToken.key`），它们会原样留在标题里。
 */
export function parseQuickAdd(
  text: string,
  now: Date,
  subjects: QuickAddSubject[] = [],
  ignored: Iterable<string> = [],
  tx: TranslatePhrase = raw,
): QuickAddResult {
  const skip = new Set(ignored);
  const today = startOfDay(now);
  const tokens: QuickAddToken[] = [];
  const taken = new Set<QuickAddChipKind>();
  // 被取消的复合片段（如「截止周五」）仍占着位置，避免其中的日期被当成别的字段再次解析
  const reserved: Match[] = [];
  const overlaps = (match: Match) =>
    tokens.some((token) => match.start < token.end && token.start < match.end)
    || reserved.some((item) => match.start < item.end && item.start < match.end);
  const before = (match: Match) => (match.start > 0 ? text[match.start - 1] : "");
  const after = (match: Match) => (match.end < text.length ? text[match.end] : "");

  const accept = (
    kind: QuickAddChipKind, match: Match, label: string, extra: Partial<QuickAddToken> = {},
  ): boolean => {
    tokens.push({ key: `${kind}:${match.raw}`, kind, raw: match.raw, start: match.start, end: match.end, label, ...extra });
    return true;
  };
  const usable = (kind: QuickAddChipKind, match: Match, single = true) =>
    !(single && taken.has(kind)) && !skip.has(`${kind}:${match.raw}`) && !overlaps(match);

  const isValidPriorityWord = (match: Match) => {
    const prev = before(match);
    const rest = text.slice(match.end);
    if (isAscii(prev) || isAscii(after(match))) return false;
    // 两边都紧贴正文多半是词的一部分，如「复习高优先级抢占」「分析高优生作业」
    const visible = masked();
    const glued = (char: string | undefined) => char !== undefined && /\p{L}/u.test(char);
    if (glued(visible[match.start - 1]) && glued(visible[match.end])) return false;
    if (match.raw === "高优") {
      if (/[提调升拉降放最更偏较]/.test(prev)) return false;
      return !/^(?:惠|质|良|美|秀|势|化|先|点)/.test(rest);
    }
    if (/[提调升拉降放最更偏较初高]/.test(prev)) return false;
    return !/^(?:队列|调度)/.test(rest);
  };
  const masked = () => {
    // 按 UTF-16 码元遮蔽已占片段，确保含 emoji 时 regex 下标仍与 slice 一致
    const chars = text.split("");
    for (const item of [...tokens, ...reserved]) {
      for (let i = item.start; i < item.end; i += 1) chars[i] = "\u0000";
    }
    return chars.join("");
  };

  let deadlineDate: string | null = null;
  let scheduledDate: Date | null = null;
  let compoundDate: { end: number; period: string } | null = null;
  let clock: { hour: number; minute: number } | null = null;
  let durationMinutes: number | null = null;
  let priority: TaskPriority = 4;
  let subjectId: string | null = null;
  const labels: string[] = [];
  let reminderMinutes: number | undefined;

  // 先占住完整提醒短语，取消或不支持的提醒也不能误识别成任务时长。
  for (const match of matchesOf(["提醒我?\\s*(?:提前\\s*\\d+\\s*(?:分钟|小时|天)|准时)"], "", text)) {
    const key = `time:${match.raw}`;
    const value = /准时/.test(match.raw) ? 0 : (() => {
      const part = /(\d+)\s*(分钟|小时|天)/.exec(match.raw)!;
      return Number(part[1]) * (part[2] === "天" ? 1440 : part[2] === "小时" ? 60 : 1);
    })();
    if (skip.has(key) || reminderMinutes !== undefined || ![0, 5, 10, 15, 30, 60, 120, 1440].includes(value)) {
      reserved.push(match);
      continue;
    }
    reminderMinutes = value;
    accept("time", match, value === 0 ? tx("准时提醒") : tx("提前 {minutes} 分钟提醒", { minutes: value }), { field: "reminderMinutes" });
  }

  // 1. 截止日：「截止X」「ddl X」「X前」，其中可带一个时间，截止日只取日期
  const deadlineSources = [
    `(?:截止日期|截止|ddl|deadline)\\s*(?:是|为|于|到|:|：)?\\s*(?:${DATE_SRC})${TIME_SUFFIX_SRC}`,
    `(?:${DATE_SRC})${TIME_SUFFIX_SRC}\\s*前`,
  ];
  for (const match of matchesOf(deadlineSources, "i", text)) {
    if (overlaps(match)) continue;
    if (skip.has(`deadline:${match.raw}`)) {
      reserved.push(match);
      continue;
    }
    if (taken.has("deadline")) continue;
    const dateMatch = new RegExp(DATE_SRC).exec(match.raw);
    if (!dateMatch) continue;
    const date = resolveDate(dateMatch[0], today);
    if (!date) continue;
    deadlineDate = formatYmd(date);
    taken.add("deadline");
    accept("deadline", match, tx("截止 {date}", { date: dateLabel(date, today, tx) }));
  }

  // 2. #标签 / #空间名
  for (const match of matchesOf(["#[^\\s#，。,；;！!？?、]+"], "", text)) {
    const name = match.raw.slice(1);
    if (isAscii(before(match)) || name.length > MAX_LABEL_LENGTH || !usable("label", match, false)) continue;
    const subject: QuickAddSubject | undefined = subjectId === null
      ? subjects.find((item) => item.name.toLowerCase() === name.toLowerCase())
      : undefined;
    if (subject) {
      subjectId = subject.id;
      accept("subject", match, `#${subject.name}`, { subjectId: subject.id, key: `label:${match.raw}` });
    } else if (labels.length < MAX_LABELS && !labels.includes(name)) {
      labels.push(name);
      accept("label", match, `#${name}`);
    }
  }

  // 3. 优先级 p1~p4 或中文优先级词（高优/高优先级/中优先级/低优先级）
  for (const match of matchesOf(["[pP][1-4]", PRIORITY_WORD_SRC], "", text)) {
    if (!usable("priority", match)) continue;
    let nextPriority: TaskPriority;
    if (match.raw in PRIORITY_WORD_MAP) {
      if (!isValidPriorityWord(match)) continue;
      nextPriority = PRIORITY_WORD_MAP[match.raw];
    } else {
      if (isAscii(before(match)) || isAscii(after(match))) continue;
      nextPriority = Number(match.raw[1]) as TaskPriority;
    }
    priority = nextPriority;
    taken.add("priority");
    accept("priority", match, `P${priority}`);
  }

  // 4. 计划日期（先于时间点解析，避免「晚 8 点」吃掉「明晚」的「晚」）
  for (const match of matchesOf([DATE_SRC], "", text)) {
    if (overlaps(match) || taken.has("date")) continue;
    const prev = before(match);
    if (isDigit(prev)) continue;
    if (/^(?:下周|下星期|下礼拜|本周|这周|周|星期|礼拜)/.test(match.raw) && /[上每]/.test(prev)) continue;
    if (/^\d{1,2}号$/.test(match.raw) && /[楼线门口院]/.test(after(match))) continue;
    if (skip.has(`date:${match.raw}`)) {
      // 取消合写日期词时也保留占位，防止后面的时间解析吞掉其中的「早/晚」
      if (compoundPeriod(match.raw)) reserved.push(match);
      continue;
    }
    const date = resolveDate(match.raw, today);
    if (!date) continue;
    scheduledDate = date;
    taken.add("date");
    const period = compoundPeriod(match.raw);
    if (period) compoundDate = { end: match.end, period };
    accept("date", match, dateLabel(date, today, tx));
  }

  // 5. 时间点（在遮蔽已占片段后的文本上匹配，让「明晚 8 点」只匹配「8 点」并继承「晚」）
  for (const match of matchesOf([TIME_SRC], "", masked())) {
    if (!usable("time", match) || isDigit(before(match)) || /[:：.]/.test(before(match))) continue;
    const anchoredToCompound = Boolean(
      compoundDate && /^\s*$/.test(text.slice(compoundDate.end, match.start)),
    );
    const time = resolveTime(match.raw, compoundDate?.period);
    if (!time) continue;
    if (!time.hasPeriod && POINT_BEFORE_RE.test(text.slice(0, match.start))) continue;
    if (time.isBareClock && !anchoredToCompound && POINT_AFTER_RE.test(text.slice(match.end))) continue;
    clock = { hour: time.hour, minute: time.minute };
    taken.add("time");
    accept("time", match, `${pad(time.hour)}:${pad(time.minute)}`);
  }

  // 6. 时长
  for (const match of matchesOf([DURATION_SRC], "", text)) {
    if (!usable("duration", match) || isDigit(before(match))) continue;
    const minutes = resolveDuration(match.raw);
    if (minutes === null) continue;
    durationMinutes = minutes;
    taken.add("duration");
    accept("duration", match, durationLabel(minutes, tx));
  }

  tokens.sort((a, b) => a.start - b.start);

  let cursor = 0;
  let rest = "";
  for (const token of tokens) {
    rest += text.slice(cursor, token.start);
    cursor = token.end;
  }
  rest += text.slice(cursor);
  const title = rest.replace(/\s+/g, " ").replace(/^[\s，,、；;:：]+|[\s，,、；;:：]+$/g, "");

  const scheduledYmd = scheduledDate ? formatYmd(scheduledDate) : clock ? formatYmd(today) : null;
  return {
    title,
    tokens,
    fields: {
      title,
      priority,
      labels,
      subjectId,
      scheduledDate: scheduledYmd,
      scheduledStartAt: scheduledYmd && clock ? `${scheduledYmd}T${pad(clock.hour)}:${pad(clock.minute)}` : null,
      durationMinutes,
      deadlineDate,
      ...(reminderMinutes !== undefined ? { reminderMinutes } : {}),
    },
  };
}

/** 转成 createTask 的入参：没有值的字段不发送 */
export function quickAddToInput(fields: QuickAddFields): TaskInput {
  const input: TaskInput = { title: fields.title.slice(0, 200), priority: fields.priority };
  if (fields.labels.length) input.labels = fields.labels;
  if (fields.subjectId) input.subjectId = fields.subjectId;
  if (fields.scheduledDate) input.scheduledDate = fields.scheduledDate;
  if (fields.scheduledStartAt) input.scheduledStartAt = fields.scheduledStartAt;
  if (fields.durationMinutes !== null) input.durationMinutes = fields.durationMinutes;
  if (fields.deadlineDate) input.deadlineDate = fields.deadlineDate;
  if (fields.reminderMinutes != null) input.reminderMinutes = fields.reminderMinutes;
  return input;
}
