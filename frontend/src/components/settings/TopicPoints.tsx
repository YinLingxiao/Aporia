"use client";

import { useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { memoryState, type MemoryState } from "@/lib/chat/memoryGroups";
import type { LearnerMemory, MemoryEvidence } from "@/lib/chat/types";
import styles from "./MemorySettingsPane.module.css";

const PAGE = 10;
const GROUPS: Array<{ state: MemoryState; label: string }> = [
  { state: "review", label: "待巩固" },
  { state: "improving", label: "改善中" },
  { state: "mastered", label: "已掌握" },
];

/** 依据：确实有前后两次原话时才并排对比，否则只留最近一条。 */
function Basis({ evidence }: { evidence: MemoryEvidence[] }) {
  const { tx } = useI18n();
  const said = evidence.filter((item) => item.quote && item.source !== "inferred");
  const first = said[0];
  const last = said[said.length - 1];
  if (first && first.quote !== last.quote) {
    return (
      <>
        <p>{tx("以前：“{quote}”", { quote: first.quote })}</p>
        <p>{tx("最近：“{quote}”", { quote: last.quote })}</p>
      </>
    );
  }
  if (last) return <p>{tx("原话依据：“{quote}”", { quote: last.quote })}</p>;
  const inferred = [...evidence].reverse().find((item) => item.quote);
  return inferred ? <p>{tx("依据：{basis}", { basis: inferred.quote })}</p> : null;
}

function PointGroup({ label, items, open }: { label: string; items: LearnerMemory[]; open: boolean }) {
  const { tx } = useI18n();
  const [shown, setShown] = useState(PAGE);
  return (
    <details className={styles.pointGroup} open={open}>
      <summary>{tx(label)} <span>{items.length}</span></summary>
      <ul>
        {items.slice(0, shown).map((memory) => (
          <li key={memory.id}>
            <details className={styles.point}>
              <summary>
                <strong>{memory.topic}</strong>
                <span>{memory.summary}</span>
              </summary>
              <div className={styles.pointBody}>
                <p>{memory.summary}</p>
                <Basis evidence={memory.evidence} />
              </div>
            </details>
          </li>
        ))}
      </ul>
      {items.length > shown && (
        <button type="button" className={styles.more} onClick={() => setShown((count) => count + PAGE)}>
          {tx("显示更多（还有 {count} 个）", { count: items.length - shown })}
        </button>
      )}
    </details>
  );
}

/** 一个空间的知识点：没学会的排在前面，已掌握的默认收起，每个一行，点开看依据。 */
export function TopicPoints({ memories }: { memories: LearnerMemory[] }) {
  const groups = GROUPS
    .map((group) => ({ ...group, items: memories.filter((memory) => memoryState(memory) === group.state) }))
    .filter((group) => group.items.length > 0);
  return (
    <div className={styles.points}>
      {groups.map((group) => (
        <PointGroup key={group.state} label={group.label} items={group.items}
          open={group.state !== "mastered" || groups.length === 1} />
      ))}
    </div>
  );
}
