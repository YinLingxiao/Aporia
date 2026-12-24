"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { useDismissablePanel } from "@/hooks/useDismissablePanel";
import { toApiError } from "@/lib/api/errors";
import { chatApi } from "@/lib/chat/api";
import { conceptGraphApi, type ConceptGraphResult, type FogConcept } from "@/lib/chat/conceptGraph";
import { insightsApi, type InsightThread, type SubjectInsights } from "@/lib/chat/insights";
import type { KnowledgePoint, MasteryLevel } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { localeOf, type Language } from "@/lib/i18n";
import styles from "./ConceptGraph.module.css";

const VB = 860;
const CX = 430;
const CY = 430;
const RADIUS = { inner: 132, mid: 230, outer: 318 } as const;
const IDENTITY = { x: 0, y: 0, k: 1 };

export interface AttackTarget {
  kind: "misconception" | "fog";
  label: string;
  summary: string;
}

type Ring = keyof typeof RADIUS;
type GraphKind = "mastery" | "resolved-thread" | "misconception" | "open-thread" | "fog";

interface GraphNode {
  id: string;
  kind: GraphKind;
  ring: Ring;
  label: string;
  summary: string;
  updatedAt: string;
  quotes: string[];
  x: number;
  y: number;
}

/** 各环的起始角错开，免得三环的点和字都挤在同一条半径上 */
const RING_TURN: Record<Ring, number> = { inner: 0, mid: 0.45, outer: 0.2 };

const TYPE_LABEL: Record<GraphKind, string> = {
  mastery: "掌握记录",
  "resolved-thread": "已解决支线",
  misconception: "误区",
  "open-thread": "进行中支线",
  fog: "待解锁",
};

function charWidth(char: string): number {
  return char.charCodeAt(0) > 127 ? 1 : 0.58;
}

function visualWidth(text: string): number {
  return Array.from(text).reduce((sum, char) => sum + charWidth(char), 0);
}

/** 按视觉宽度折行（最多 maxLines 行），超出时只在最后一行末尾加省略号。 */
export function wrapLabelText(text: string, maxUnits: number, maxLines: number): { lines: string[]; truncated: boolean } {
  const chars = Array.from(text);
  const limit = Math.max(4, maxUnits);
  if (visualWidth(text) <= limit) return { lines: [text], truncated: false };
  const lines: string[] = [];
  let cursor = 0;
  for (let lineIndex = 0; lineIndex < maxLines && cursor < chars.length; lineIndex += 1) {
    const isLast = lineIndex === maxLines - 1;
    let out = "";
    let used = 0;
    while (cursor < chars.length) {
      const char = chars[cursor];
      const w = charWidth(char);
      if (used + w > limit && out.length > 0) break;
      out += char;
      used += w;
      cursor += 1;
    }
    if (isLast && cursor < chars.length) {
      lines.push(`${out.replace(/(?<=.{2})[（(][^）)]*$/, "")}…`);
      return { lines, truncated: true };
    }
    // 不把「（演示）」这样的括号拆到两行
    const open = isLast || cursor >= chars.length ? null : /(?<=.{2})[（(][^）)]*$/.exec(out);
    if (open) {
      cursor -= Array.from(open[0]).length;
      out = out.slice(0, open.index);
    }
    lines.push(out);
  }
  return { lines, truncated: cursor < chars.length };
}

function truncate(text: string, limit: number) {
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}…`;
}

function formatTime(iso: string, lang: Language) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(localeOf(lang), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function nodeRadius(count: number, radius: number) {
  if (count <= 1) return 8;
  return Math.max(4.5, Math.min(8, ((2 * Math.PI * radius) / count) * 0.22));
}

function place(partial: Omit<GraphNode, "x" | "y">[]): GraphNode[] {
  const sorted = [...partial].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sorted.map((node, index) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * (index + RING_TURN[node.ring])) / sorted.length;
    const radius = RADIUS[node.ring];
    return { ...node, x: CX + Math.cos(angle) * radius, y: CY + Math.sin(angle) * radius };
  });
}

function layout(insights: SubjectInsights, fog: FogConcept[], generatedAt: string) {
  const partial: Omit<GraphNode, "x" | "y">[] = [];
  for (const memory of insights.mastered) {
    partial.push({
      id: memory.id, kind: "mastery", ring: "inner", label: memory.topic, summary: memory.summary,
      updatedAt: memory.updatedAt, quotes: [],
    });
  }
  for (const thread of insights.threads) {
    if (thread.status !== "resolved") continue;
    partial.push({
      id: thread.id, kind: "resolved-thread", ring: "inner", label: thread.title,
      summary: [thread.summary, ...thread.takeaways].filter(Boolean).join("\n"),
      updatedAt: thread.resolvedAt || thread.updatedAt, quotes: [],
    });
  }
  for (const memory of insights.misconceptions) {
    partial.push({
      id: memory.id, kind: "misconception", ring: "mid", label: memory.topic, summary: memory.summary,
      updatedAt: memory.updatedAt,
      quotes: memory.evidence.filter((item) => item.source !== "inferred" && item.signal === "supports" && item.quote.trim()).map((item) => item.quote).slice(0, 3),
    });
  }
  for (const thread of insights.threads) {
    if (thread.status === "resolved") continue;
    partial.push({
      id: thread.id, kind: "open-thread", ring: "mid", label: thread.title, summary: thread.summary,
      updatedAt: thread.updatedAt, quotes: [],
    });
  }
  const known = new Set(partial.map((node) => node.id));
  for (const concept of fog) {
    if (known.has(concept.id)) continue;
    known.add(concept.id);
    partial.push({
      id: concept.id, kind: "fog", ring: "outer", label: concept.name, summary: concept.summary,
      updatedAt: generatedAt, quotes: [],
    });
  }
  const nodes = (["inner", "mid", "outer"] as const).flatMap((ring) => place(partial.filter((node) => node.ring === ring)));
  const seen = new Set<string>();
  const edges: Array<[string, string]> = [];
  const add = (a: string, b: string) => {
    if (!a || !b || a === b || !known.has(a) || !known.has(b)) return;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(a < b ? [a, b] : [b, a]);
  };
  for (const thread of insights.threads) {
    for (const memoryId of thread.memoryIds) add(thread.id, memoryId);
  }
  for (const concept of fog) {
    for (const relatedId of concept.relatedIds) add(concept.id, relatedId);
  }
  return { nodes, edges };
}

function levelsByNode(knowledge: KnowledgePoint[], fog: FogConcept[]) {
  const levels = new Map<string, MasteryLevel | null>();
  const byPoint = new Map(knowledge.map((point) => [point.id, point.level]));
  for (const point of knowledge) {
    for (const id of point.memoryIds) levels.set(id, point.level);
    for (const id of point.threadIds) {
      const previous = levels.get(id);
      if (previous === undefined) levels.set(id, point.level);
      else if (previous !== point.level) levels.set(id, null);
    }
  }
  for (const concept of fog) {
    const level = concept.knowledgeId && byPoint.get(concept.knowledgeId);
    if (level) levels.set(concept.id, level);
  }
  return levels;
}

export function labelOf(node: Pick<GraphNode, "ring" | "label" | "x" | "y">, count: number, ink = 1) {
  const radius = RADIUS[node.ring];
  const next = node.ring === "inner" ? RADIUS.mid : node.ring === "mid" ? RADIUS.outer : null;
  const dot = nodeRadius(count, radius) * Math.min(ink, 1.8);
  const gap = next == null ? CX - radius - dot - 14 : next - radius - dot * 2 - 16;
  const chord = count <= 1 ? gap : 2 * radius * Math.sin(Math.PI / count) - dot;
  const sortedAngle = Math.atan2(node.y - CY, node.x - CX);
  const cos = Math.cos(sortedAngle);
  const sin = Math.sin(sortedAngle);
  const labelR = radius + dot + 9 * ink;
  const anchor = cos > 0.3 ? "start" as const : cos < -0.3 ? "end" as const : "middle" as const;
  const x = CX + cos * labelR;
  const baseY = CY + sin * labelR + (Math.abs(cos) <= 0.3 ? (sin >= 0 ? 4 : -4) : 0);
  // 留出 10px 画布边距；横向留白充足时放宽上限，节点稀疏时允许折成两行。
  const canvasMax = anchor === "start"
    ? VB - 10 - x
    : anchor === "end"
      ? x - 10
      : 2 * Math.min(x - 10, VB - 10 - x);
  const horizRoom = anchor === "middle"
    ? Math.min(canvasMax, count <= 1 ? VB - 20 : Math.max(gap, chord))
    : Math.min(canvasMax, gap);
  const maxUnits = Math.max(4, Math.min(12, Math.floor(horizRoom / (11.5 * ink))));
  const arc = count <= 1 ? VB : 2 * labelR * Math.sin(Math.PI / count);
  // 窄面板里字相对环距更大（ink 高），两行会压到邻环，保持单行
  const maxLines = arc >= 56 * ink && ink <= 1.7 ? 2 : 1;
  const lineHeight = 13 * ink;
  const wrapped = wrapLabelText(node.label, maxUnits, maxLines);
  // 顶部正中的标签向上抬起，给第二行留位置，避免压到圆点。
  const y = anchor === "middle" && sin < 0
    ? baseY - (wrapped.lines.length - 1) * lineHeight
    : baseY;
  return {
    text: wrapped.lines.join(""),
    lines: wrapped.lines,
    truncated: wrapped.truncated,
    lineHeight,
    full: node.label,
    x,
    y,
    anchor,
    dot,
  };
}

interface Box { x: number; y: number; w: number; h: number }
type LabelSpot = ReturnType<typeof labelOf>;

/** 数字越小越先占位置 */
const LABEL_PRIORITY: Record<GraphKind, number> = { misconception: 0, "open-thread": 1, mastery: 2, "resolved-thread": 3, fog: 4 };

function labelBox(label: LabelSpot, ink: number): Box {
  const w = Math.max(...label.lines.map(visualWidth)) * 11 * ink;
  const x = label.x - (label.anchor === "end" ? w : label.anchor === "middle" ? w / 2 : 0);
  return { x, y: label.y - label.lineHeight / 2, w, h: label.lineHeight * label.lines.length };
}

const overlaps = (a: Box, b: Box, gap: number) =>
  a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;

/**
 * 给每个标签找一个不压圆点、不压别的字的位置：先试朝外的默认位置，再试上下左右。
 * 都放不下就先不画，悬停、聚焦或选中时再显示；放大视图后地方变大，会自动补回来。
 */
export function placeLabels(
  nodes: readonly Pick<GraphNode, "id" | "kind" | "ring" | "label" | "x" | "y">[], ink: number, hubRadius: number,
): Map<string, { label: LabelSpot; visible: boolean }> {
  const counts = { inner: 0, mid: 0, outer: 0 };
  for (const node of nodes) counts[node.ring] += 1;
  const base = new Map(nodes.map((node) => [node.id, labelOf(node, counts[node.ring], ink)]));
  const dots = nodes.map((node) => {
    const r = base.get(node.id)!.dot;
    return { x: node.x - r, y: node.y - r, w: r * 2, h: r * 2 };
  });
  const taken: Box[] = [{ x: CX - hubRadius, y: CY - hubRadius, w: hubRadius * 2, h: hubRadius * 2 }, ...dots];
  const placed = new Map<string, { label: LabelSpot; visible: boolean }>();
  for (const node of [...nodes].sort((a, b) => LABEL_PRIORITY[a.kind] - LABEL_PRIORITY[b.kind])) {
    const first = base.get(node.id)!;
    const wrapped = wrapLabelText(node.label, 9, 1);
    const line = { ...first, text: wrapped.lines.join(""), lines: wrapped.lines, truncated: wrapped.truncated };
    const side = first.dot + 6 * ink;
    const drop = first.dot + 10 * ink;
    const spots: LabelSpot[] = [
      first,
      { ...line, x: node.x, y: node.y + drop, anchor: "middle" },
      { ...line, x: node.x, y: node.y - drop, anchor: "middle" },
      { ...line, x: node.x + side, y: node.y, anchor: "start" },
      { ...line, x: node.x - side, y: node.y, anchor: "end" },
    ];
    const fit = spots.find((spot) => {
      const box = labelBox(spot, ink);
      return box.x >= 4 && box.x + box.w <= VB - 4 && box.y >= 4 && box.y + box.h <= VB - 4
        && !taken.some((other) => overlaps(box, other, 2 * ink));
    });
    if (fit) taken.push(labelBox(fit, ink));
    placed.set(node.id, { label: fit ?? first, visible: Boolean(fit) });
  }
  return placed;
}

function linkedThreads(nodeId: string, insights: SubjectInsights, edges: Array<[string, string]>) {
  const neighbor = new Set<string>([nodeId]);
  for (const [a, b] of edges) {
    if (a === nodeId) neighbor.add(b);
    if (b === nodeId) neighbor.add(a);
  }
  return insights.threads.filter((thread) => neighbor.has(thread.id) || thread.memoryIds.some((id) => neighbor.has(id)));
}

/** 学过的点：确认掌握才用绿色，证据还不够的用灰色，免得绿点旁边写着「未掌握」 */
const isConfirmed = (level: MasteryLevel | null | undefined) => level === undefined || level === "mastered";

function Mark({ kind }: { kind: GraphKind | "unsure" }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
      {kind === "mastery" && <circle cx="6" cy="6" r="3.2" className={styles.solidGreen} />}
      {kind === "unsure" && <circle cx="6" cy="6" r="3.2" className={styles.solidGrey} />}
      {kind === "misconception" && <circle cx="6" cy="6" r="3.2" className={cx(styles.solidRed, styles.breathe)} />}
      {kind === "open-thread" && (
        <circle cx="6" cy="6" r="3.2" className={styles.half} strokeDasharray={`${Math.PI * 3.2} ${Math.PI * 3.2}`} transform="rotate(-90 6 6)" />
      )}
      {kind === "fog" && <circle cx="6" cy="6" r="3.2" className={styles.fogNode} />}
    </svg>
  );
}

export function ConceptGraph({
  subjectId, subjectName, onAttack, onOpenThread, onStart,
}: {
  subjectId: string;
  subjectName: string;
  onAttack: (target: AttackTarget) => Promise<void>;
  onOpenThread: (threadId: string) => void;
  onStart?: () => void;
}) {
  const { t, tx, lang } = useI18n();
  const [insights, setInsights] = useState<SubjectInsights | null>(null);
  const [fog, setFog] = useState<ConceptGraphResult | null>(null);
  const [knowledge, setKnowledge] = useState<{ subjectId: string; points: KnowledgePoint[] } | null>(null);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const [fogLoading, setFogLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [cam, setCam] = useState(IDENTITY);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const [attacking, setAttacking] = useState(false);
  const [attackError, setAttackError] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  // 视图坐标系固定为 VB，面板越窄缩放越小；按比例放大字号和节点，屏幕上的文字始终可读
  const [ink, setInk] = useState(1.6);
  const hubScale = Math.min(ink, 1.8);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const size = Math.min(entry.contentRect.width, entry.contentRect.height || entry.contentRect.width);
      if (size > 0) setInk(Math.round(Math.min(2.6, Math.max(1, VB / size)) * 10) / 10);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  });
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null);
  const dragged = useRef(false);
  const requestId = useRef(0);

  const reload = useCallback(async (force: boolean) => {
    const token = ++requestId.current;
    const loadKnowledge = async () => {
      try {
        const points = await chatApi.spaceKnowledge(subjectId);
        if (requestId.current === token) setKnowledge({ subjectId, points });
      } catch {
        // The graph remains usable when the knowledge request fails.
      }
    };
    setFogLoading(true);
    setInsightsError(null);
    const initialKnowledge = loadKnowledge();
    try {
      const data = await insightsApi.getInsights(subjectId);
      if (requestId.current !== token) return;
      setInsights(data);
    } catch (error) {
      if (requestId.current !== token) return;
      setInsightsError(toApiError(error).message);
      setFogLoading(false);
      return;
    }
    try {
      const graph = await conceptGraphApi.get(subjectId, { force });
      if (requestId.current !== token) return;
      setFog(graph);
      if (!graph.cached && graph.nodes.length > 0) {
        await initialKnowledge;
        if (requestId.current === token) await loadKnowledge();
      }
    } catch (error) {
      if (requestId.current !== token) return;
      setFog({
        subjectId, generatedAt: "", cached: false, degraded: true,
        notice: toApiError(error).message, model: null, nodes: [],
      });
    } finally {
      if (requestId.current === token) setFogLoading(false);
    }
  }, [subjectId]);

  useEffect(() => {
    setInsights(null);
    setFog(null);
    setKnowledge(null);
    setSelected(null);
    setCam(IDENTITY);
    setTip(null);
    void reload(false);
    return () => { requestId.current += 1; };
  }, [reload]);

  const fogNodes = fog?.subjectId === subjectId ? fog.nodes : [];
  const graph = insights?.subject.id === subjectId ? layout(insights, fogNodes, fog?.generatedAt ?? "") : null;
  const points = knowledge?.subjectId === subjectId ? knowledge.points : null;
  const levels = points && levelsByNode(points, fogNodes);
  const showGraph = Boolean(graph && graph.nodes.length > 0);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !showGraph) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      const point = svg.createSVGPoint();
      point.x = event.clientX;
      point.y = event.clientY;
      const cursor = point.matrixTransform(matrix.inverse());
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setCam((current) => {
        const k = Math.min(2.8, Math.max(0.55, current.k * factor));
        const contentX = (cursor.x - current.x) / current.k;
        const contentY = (cursor.y - current.y) / current.k;
        return { k, x: cursor.x - contentX * k, y: cursor.y - contentY * k };
      });
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [showGraph]);

  const selectedNode = graph?.nodes.find((node) => node.id === selected) ?? null;
  const drawerRef = useRef<HTMLElement>(null);
  useDismissablePanel(Boolean(selectedNode && insights), drawerRef, () => setSelected(null));
  const name = insights?.subject.name || subjectName;
  const settled = graph?.nodes.filter((node) => node.ring === "inner").length ?? 0;
  const pending = graph?.nodes.filter((node) => node.ring === "mid").length ?? 0;
  const locked = graph?.nodes.filter((node) => node.ring === "outer").length ?? 0;
  const masteryShare = points?.length ? points.filter((point) => point.level === "mastered").length / points.length : 0;
  const progress = 2 * Math.PI * 40;

  /** 放大时字号在屏幕上保持不变，腾出来的地方用来多显示几个标签 */
  const labelInk = Math.max(0.6, Math.round((ink / Math.max(1, cam.k)) * 10) / 10);
  const spots = graph && placeLabels(graph.nodes, labelInk, 58 * hubScale);
  const levelOf = (id: string) => {
    if (!levels) return undefined;
    const level = levels.get(id);
    return level === undefined ? "insufficient_evidence" as const : level;
  };
  const learned = graph?.nodes.filter((node) => node.ring === "inner") ?? [];
  const confirmed = learned.filter((node) => isConfirmed(levelOf(node.id))).length;

  const showTip = (event: { clientX: number; clientY: number }, full: string, needed: boolean) => {
    if (!needed) {
      setTip(null);
      return;
    }
    const bounds = stageRef.current?.getBoundingClientRect();
    if (!bounds) return;
    let x = event.clientX - bounds.left + 10;
    const y = event.clientY - bounds.top + 14;
    if (x > bounds.width - 180) x = Math.max(8, x - 188);
    setTip({ x, y, text: full });
  };

  const attack = async (node: GraphNode) => {
    if (node.kind !== "misconception" && node.kind !== "fog") return;
    setAttacking(true);
    setAttackError(null);
    try {
      await onAttack({ kind: node.kind, label: node.label, summary: node.summary });
    } catch (error) {
      setAttackError(toApiError(error).message);
    } finally {
      setAttacking(false);
    }
  };

  const counts = {
    misconception: graph?.nodes.filter((node) => node.kind === "misconception").length ?? 0,
    "open-thread": graph?.nodes.filter((node) => node.kind === "open-thread").length ?? 0,
    fog: locked,
  };

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <span className={styles.muted}>{fogLoading ? tx("正在推演接下来学什么") : fog?.degraded ? tx("「待解锁」还没生成") : tx("由内到外：学过 · 在攻克 · 待解锁")}</span>
        <span className={styles.toolbarSpacer} />
        <button type="button" className={styles.toolBtn} onClick={() => void reload(true)} disabled={fogLoading}>{tx("刷新")}</button>
        <button type="button" className={styles.toolBtn} onClick={() => setCam(IDENTITY)}>{tx("重置视图")}</button>
      </div>
      {fog?.notice && <p className={styles.notice} role="status">{tx(fog.notice)}</p>}
      {insightsError && !insights ? (
        <div className={styles.message} role="alert">
          <p>{insightsError}</p>
          <button type="button" className={styles.toolBtn} onClick={() => void reload(false)}>{tx("重试")}</button>
        </div>
      ) : !insights || !graph ? (
        <p className={styles.empty}>{tx("正在整理这个空间的知识…")}</p>
      ) : !showGraph ? (
        <div className={styles.empty}>
          <strong>{tx("讲过的概念会画在这里。")}</strong>
          {onStart && <button type="button" className={styles.toolBtn} onClick={onStart}>{tx("去主线讲一讲")}</button>}
          {fogLoading && <p className={styles.muted}>{tx("正在根据空间目标推演接下来学什么…")}</p>}
        </div>
      ) : (
        <>
          {settled + pending === 0 && (
            <p className={styles.guide}>
              {tx("掌握和误区会落到环上。先在主线里讲一讲你的理解。")}
            </p>
          )}
          <div className={styles.stage} ref={stageRef}>
            <svg
              ref={svgRef}
              viewBox={`0 0 ${VB} ${VB}`}
              style={{ "--ink": ink } as CSSProperties}
              role="application"
              aria-label={tx("{name}的知识迷雾拓扑图", { name })}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                const target = event.target as Element;
                if (target.closest("[data-node]")) return;
                drag.current = { px: event.clientX, py: event.clientY, x: cam.x, y: cam.y };
                dragged.current = false;
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                const start = drag.current;
                const svg = svgRef.current;
                if (!start || !svg) return;
                const matrix = svg.getScreenCTM();
                if (!matrix) return;
                const dx = (event.clientX - start.px) / matrix.a;
                const dy = (event.clientY - start.py) / matrix.d;
                if (Math.hypot(event.clientX - start.px, event.clientY - start.py) > 3) dragged.current = true;
                setCam((current) => ({ ...current, x: start.x + dx, y: start.y + dy }));
              }}
              onPointerUp={() => { drag.current = null; }}
              onPointerCancel={() => { drag.current = null; }}
              onClick={() => {
                if (dragged.current) {
                  dragged.current = false;
                  return;
                }
                setSelected(null);
              }}
            >
              <g transform={`translate(${cam.x} ${cam.y}) scale(${cam.k})`} style={{ "--ink": labelInk } as CSSProperties}>
                <circle cx={CX} cy={CY} r={RADIUS.inner} className={styles.guide} />
                <circle cx={CX} cy={CY} r={RADIUS.mid} className={styles.guide} />
                <circle cx={CX} cy={CY} r={RADIUS.outer} className={cx(styles.guide, styles.guideOuter)} />
                {graph.edges.map(([a, b]) => {
                  const from = graph.nodes.find((node) => node.id === a);
                  const to = graph.nodes.find((node) => node.id === b);
                  if (!from || !to) return null;
                  return <line key={`${a}|${b}`} x1={from.x} y1={from.y} x2={to.x} y2={to.y} className={styles.edge} />;
                })}
                <circle cx={CX} cy={CY} r={58 * hubScale} className={styles.hub} />
                <circle cx={CX} cy={CY} r={40 * hubScale} className={styles.track} />
                {masteryShare > 0 && (
                  <circle
                    cx={CX}
                    cy={CY}
                    r={40 * hubScale}
                    className={styles.value}
                    strokeDasharray={`${masteryShare * progress * hubScale} ${progress * hubScale}`}
                    transform={`rotate(-90 ${CX} ${CY})`}
                  />
                )}
                <text x={CX} y={CY} dominantBaseline="central" className={styles.centerName}>{truncate(name.replace(/(?<=.{2})[（(].*$/, ""), 6)}</text>
                <title>{name}</title>
                {graph.nodes.map((node) => {
                  const on = selected === node.id;
                  const level = levelOf(node.id);
                  const badge = level ? t(`knowledge.${level}`) : "";
                  const { label, visible } = spots!.get(node.id)!;
                  const tipText = [label.full, badge].filter(Boolean).join(" · ");
                  return (
                    <g
                      key={node.id}
                      data-node={node.id}
                      data-level={level ?? undefined}
                      className={styles.node}
                      tabIndex={0}
                      role="button"
                      aria-label={[tx(TYPE_LABEL[node.kind]), node.label, badge].filter(Boolean).join(" · ")}
                      aria-pressed={on}
                      onClick={(event) => {
                        event.stopPropagation();
                        setTip(null);
                        setSelected(node.id);
                        setAttackError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setSelected(node.id);
                        }
                      }}
                      onMouseEnter={(event) => showTip(event, tipText, label.truncated || !visible || Boolean(badge))}
                      onMouseLeave={() => setTip(null)}
                      onFocus={(event) => {
                        if (typeof event.currentTarget.getBoundingClientRect !== "function") return;
                        const rect = event.currentTarget.getBoundingClientRect();
                        showTip({ clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }, tipText, label.truncated || !visible || Boolean(badge));
                      }}
                      onBlur={() => setTip(null)}
                    >
                      <circle cx={node.x} cy={node.y} r={Math.max(label.dot + 5, 12)} className={styles.hit} />
                      <circle cx={node.x} cy={node.y} r={label.dot + 3.5} className={styles.focusRing} />
                      {on && <circle cx={node.x} cy={node.y} r={label.dot + 3.5} className={styles.selectedRing} />}
                      {node.kind === "open-thread" ? (
                        <circle
                          cx={node.x}
                          cy={node.y}
                          r={label.dot}
                          className={styles.half}
                          strokeDasharray={`${Math.PI * label.dot} ${Math.PI * label.dot}`}
                          transform={`rotate(-90 ${node.x} ${node.y})`}
                        />
                      ) : (
                        <circle
                          cx={node.x}
                          cy={node.y}
                          r={label.dot}
                          className={cx(
                            node.kind === "misconception" ? styles.solidRed : node.kind === "fog" ? styles.fogNode
                              : isConfirmed(level) ? styles.solidGreen : styles.solidGrey,
                            node.kind === "misconception" && styles.breathe,
                          )}
                        />
                      )}
                      {(visible || on) && <text x={label.x} y={label.y} textAnchor={label.anchor} dominantBaseline="central" className={styles.label}>
                        {label.lines.length === 1 ? label.lines[0] : label.lines.map((line, index) => (
                          <tspan key={index} x={label.x} dy={index === 0 ? 0 : label.lineHeight}>{line}</tspan>
                        ))}
                      </text>}
                    </g>
                  );
                })}
              </g>
            </svg>
            {tip && <div className={styles.tip} style={{ left: tip.x, top: tip.y }}>{tip.text}</div>}
            {selectedNode && insights && (
              <aside ref={drawerRef} className={styles.drawer} aria-label={tx("节点详情")} onClick={(event) => event.stopPropagation()}>
                <header className={styles.drawerHead}>
                  <h2>{selectedNode.label}</h2>
                  <button type="button" className={styles.close} aria-label={tx("关闭详情")} onClick={() => setSelected(null)}>
                    <X size={14} />
                  </button>
                </header>
                <div className={styles.body}>
                  <span className={cx(styles.badge, badgeClass(selectedNode.kind))}>{tx(TYPE_LABEL[selectedNode.kind])}</span>
                  {levelOf(selectedNode.id) && <span className={styles.badge}>{t(`knowledge.${levelOf(selectedNode.id)!}`)}</span>}
                  <p className={styles.summary}>{selectedNode.summary || tx("还没有摘要。")}</p>
                  {selectedNode.kind === "misconception" && selectedNode.quotes.length > 0 && (
                    <section>
                      <h3 className={styles.blockTitle}>{tx("原话证据")}</h3>
                      {selectedNode.quotes.map((quote) => <blockquote key={quote} className={styles.quote}>{tx("「{quote}」", { quote })}</blockquote>)}
                    </section>
                  )}
                  <ThreadList
                    node={selectedNode}
                    threads={linkedThreads(selectedNode.id, insights, graph.edges)}
                    onOpenThread={onOpenThread}
                  />
                  <RelatedNodes node={selectedNode} nodes={graph.nodes} edges={graph.edges} onSelect={setSelected} />
                  {formatTime(selectedNode.updatedAt, lang) && (
                    <p className={styles.meta}>{tx("更新于 {time}", { time: formatTime(selectedNode.updatedAt, lang) })}</p>
                  )}
                  {(selectedNode.kind === "misconception" || selectedNode.kind === "fog") && (
                    <>
                      <button type="button" className={styles.attack} disabled={attacking} onClick={() => void attack(selectedNode)}>
                        {attacking ? tx("正在开启…") : tx("🎯 开启支线攻克此节点 →")}
                      </button>
                      {attackError && <p className={styles.attackError}>{attackError}</p>}
                    </>
                  )}
                </div>
              </aside>
            )}
          </div>
          <div className={styles.legend}>
            <span className={styles.legendItem}><Mark kind="mastery" />{tx("已掌握 {count}", { count: confirmed })}</span>
            <span className={styles.legendItem} title={tx("学过，但证据还不够，做一道题就能确认")}><Mark kind="unsure" />{tx("待确认 {count}", { count: learned.length - confirmed })}</span>
            <span className={styles.legendItem}><Mark kind="misconception" />{tx("误区 {count}", { count: counts.misconception })}</span>
            <span className={styles.legendItem}><Mark kind="open-thread" />{tx("进行中 {count}", { count: counts["open-thread"] })}</span>
            <span className={styles.legendItem}><Mark kind="fog" />{tx("待解锁 {count}", { count: counts.fog })}</span>
          </div>
        </>
      )}
    </div>
  );
}

function badgeClass(kind: GraphKind) {
  if (kind === "misconception") return styles.badgeMis;
  if (kind === "open-thread" || kind === "resolved-thread") return styles.badgeThread;
  if (kind === "fog") return styles.badgeFog;
  return styles.badgeMastery;
}

function ThreadList({
  node, threads, onOpenThread,
}: {
  node: GraphNode;
  threads: InsightThread[];
  onOpenThread: (threadId: string) => void;
}) {
  const { tx } = useI18n();
  const items = threads.filter((thread) => thread.id !== node.id);
  const self = node.kind === "open-thread" || node.kind === "resolved-thread";
  if (!self && items.length === 0) return null;
  return (
    <section>
      <h3 className={styles.blockTitle}>{tx("关联支线")}</h3>
      {self && (
        <button type="button" className={styles.threadBtn} onClick={() => onOpenThread(node.id)}>{tx("打开此支线")}</button>
      )}
      {items.map((thread) => (
        <button key={thread.id} type="button" className={styles.threadBtn} onClick={() => onOpenThread(thread.id)}>
          {thread.status === "resolved" ? tx("已解决") : tx("进行中")} · {thread.title}
        </button>
      ))}
    </section>
  );
}

function RelatedNodes({
  node, nodes, edges, onSelect,
}: {
  node: GraphNode;
  nodes: GraphNode[];
  edges: Array<[string, string]>;
  onSelect: (id: string) => void;
}) {
  const { tx } = useI18n();
  const ids = new Set<string>();
  for (const [a, b] of edges) {
    if (a === node.id) ids.add(b);
    if (b === node.id) ids.add(a);
  }
  const related = nodes.filter((item) => ids.has(item.id) && item.kind !== "open-thread" && item.kind !== "resolved-thread");
  if (related.length === 0) return null;
  return (
    <section>
      <h3 className={styles.blockTitle}>{tx("关联节点")}</h3>
      <ul className={styles.related}>
        {related.map((item) => (
          <li key={item.id}>
            <button type="button" onClick={() => onSelect(item.id)}>{tx(TYPE_LABEL[item.kind])} · {item.label}</button>
          </li>
        ))}
      </ul>
    </section>
  );
}
