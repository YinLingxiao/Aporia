"use client";

import type { CSSProperties } from "react";
import { Plus } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { cx } from "@/lib/cx";
import bubbles from "./Bubbles.module.css";
import styles from "./AssistantIntro.module.css";

const STARTERS = ["assistant.starter1", "assistant.starter2", "assistant.starter3"] as const;
/** 没改过名字时的默认称呼，不拿来打招呼 */
const DEFAULT_NAMES = new Set(["学习者", "演示学习者"]);

interface AssistantIntroProps {
  name: string;
  /** 还没有任何学习空间：助理看不到学情，先引导去建一个 */
  noSpaces: boolean;
  /** 还没说过话时才给选项；之后这几句问候留在对话最上方 */
  fresh: boolean;
  disabled: boolean;
  onPick: (text: string) => void;
  onCreateSpace: () => void;
}

/** 助理先开口：对话最上方的问候和可点的开场问题。只在界面显示，不写进对话记录。 */
export function AssistantIntro({ name, noSpaces, fresh, disabled, onPick, onCreateSpace }: AssistantIntroProps) {
  const { t } = useI18n();
  const known = name.trim() && !DEFAULT_NAMES.has(name.trim());
  const lines = [
    known ? t("assistant.helloName", { name: name.trim() }) : t("assistant.hello"),
    t("assistant.intro"),
    t(fresh && noSpaces ? "assistant.noSpaces" : "assistant.ask"),
  ];
  const options = noSpaces
    ? [{ text: t("sidebar.newSpace"), run: onCreateSpace }]
    : STARTERS.map((key) => ({ text: t(key), run: () => onPick(t(key)) }));
  return (
    <section className={bubbles.stack} aria-label={t("assistant.title")}>
      {lines.map((line, index) => (
        <p key={index} className={cx(bubbles.bubble, fresh && bubbles.pop)} style={{ "--order": index } as CSSProperties}>
          {line}
        </p>
      ))}
      {fresh && (
        <ul className={cx(styles.options, bubbles.pop)} style={{ "--order": lines.length } as CSSProperties}>
          {options.map((option, index) => (
            <li key={option.text}>
              <button type="button" className={styles.option} disabled={disabled} onClick={option.run}>
                <span className={styles.letter} aria-hidden>{noSpaces ? <Plus size={13} /> : String.fromCharCode(65 + index)}</span>
                <span>{option.text}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
