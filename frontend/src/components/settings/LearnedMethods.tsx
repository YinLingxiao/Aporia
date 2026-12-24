"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { toApiError } from "@/lib/api/errors";
import { chatApi } from "@/lib/chat/api";
import type { CustomSkill, Subject } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import styles from "./MemorySettingsPane.module.css";
import settingsStyles from "./Settings.module.css";

const PAGE = 10;
const CONFIRM_RESET_MS = 3000;
const PLACES: Record<CustomSkill["role"], string> = {
  main: "用在：各学习空间的主对话", thread: "用在：各学习空间的支线", chat: "用在：普通对话",
};

/** AI 从用户的话里学到的做法：每条一行，点开看全文，可停用或删除。改内容在对话里说一声就行。 */
export function LearnedMethods({ subjects }: { subjects: Subject[] }) {
  const { tx } = useI18n();
  const [skills, setSkills] = useState<CustomSkill[]>([]);
  const [shown, setShown] = useState(PAGE);
  const [working, setWorking] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState("");
  const timer = useRef(0);

  useEffect(() => {
    void chatApi.listCustomSkills()
      .then((items) => setSkills(items.filter((item) => item.source === "ai")))
      .catch(() => { /* 读不到时不显示这一组 */ });
    return () => window.clearTimeout(timer.current);
  }, []);

  if (!skills.length) return null;

  const run = async (action: () => Promise<void>) => {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(toApiError(reason).message);
    } finally {
      setWorking(false);
    }
  };
  const toggle = (skill: CustomSkill) => run(async () => {
    const next = await chatApi.updateCustomSkill(skill.id, { enabled: !skill.enabled });
    setSkills((items) => items.map((item) => (item.id === skill.id ? next : item)));
  });
  const remove = (skill: CustomSkill) => {
    window.clearTimeout(timer.current);
    if (confirming !== skill.id) {
      setConfirming(skill.id);
      timer.current = window.setTimeout(() => setConfirming(null), CONFIRM_RESET_MS);
      return;
    }
    setConfirming(null);
    void run(async () => {
      await chatApi.deleteCustomSkill(skill.id);
      setSkills((items) => items.filter((item) => item.id !== skill.id));
    });
  };

  const ordered = [...skills.filter((item) => item.enabled), ...skills.filter((item) => !item.enabled)];
  return (
    <details className={settingsStyles.subgroup} data-settings-group="methods">
      <summary>{tx("AI 学会的做法")} <span className={styles.methodCount}>{skills.length}</span></summary>
      <p className={styles.hint}>{tx("你说过“以后都这样”的，遇到同类的事它会照着做。想改，在普通对话或学习空间里说一声就行。")}</p>
      {error && <p className={cx(styles.banner, styles.bannerError)} role="status">{error}</p>}
      <div className={styles.pointGroup}>
        <ul>
          {ordered.slice(0, shown).map((skill) => (
            <li key={skill.id}>
              <details className={styles.point}>
                <summary>
                  <strong>{skill.extends ? tx("补充：{name}", { name: skill.name }) : skill.name}</strong>
                  <span>{skill.enabled ? skill.description : tx("已停用")}</span>
                </summary>
                <div className={styles.pointBody}>
                  <p className={styles.methodText}>{skill.content}</p>
                  <p>{skill.subjectId
                    ? tx("用在：学习空间“{name}”", { name: subjects.find((item) => item.id === skill.subjectId)?.name ?? tx("学习空间") })
                    : tx(PLACES[skill.role])}</p>
                  <div className={styles.methodActions}>
                    <button type="button" disabled={working} aria-label={tx(skill.enabled ? "停用 {name}" : "启用 {name}", { name: skill.name })}
                      onClick={() => void toggle(skill)}>
                      {tx(skill.enabled ? "停用" : "启用")}
                    </button>
                    <button type="button" disabled={working} aria-label={tx("删除 {name}", { name: skill.name })}
                      className={cx(confirming === skill.id && styles.methodConfirm)} onClick={() => remove(skill)}>
                      {tx(confirming === skill.id ? "确认删除" : "删除")}
                    </button>
                  </div>
                </div>
              </details>
            </li>
          ))}
        </ul>
        {ordered.length > shown && (
          <button type="button" className={styles.more} onClick={() => setShown((count) => count + PAGE)}>
            {tx("显示更多（还有 {count} 个）", { count: ordered.length - shown })}
          </button>
        )}
      </div>
    </details>
  );
}
