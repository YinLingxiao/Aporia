"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ChevronDown, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import type { FileChange, GeneratedFile } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { useI18n } from "@/components/LanguageProvider";
import { localFiles, type LocalFileState, type LocalFileStatus } from "@/lib/materials/localFiles";
import styles from "./EditedFile.module.css";

const SHOWN = 2;
/** 写回或撤销后通知同一份文件的其他卡片：它们的状态也变了 */
const CHANGED_EVENT = "knowgap:local-file-changed";

/** 这几种情况要告诉用户为什么不能写回、接下来怎么办 */
const NOTES: Partial<Record<LocalFileState, string>> = {
  superseded: "后面接着改的版本已经写回原文件。",
  changed: "原文件后来又改过，写回会盖掉那些修改。可以让 AI 在最新的版本上再改一次，或先下载对照。",
  missing: "原文件已经移动或删除，请下载使用。",
  busy: "文件正被其他程序打开，或没有写入权限。关掉 Word 等程序后再试。",
  failed: "没有写成功，原文件没有改动，请再试一次。",
};

/** 之后又在它的基础上接着改过：只看最后那份就够了 */
export function isSuperseded(file: GeneratedFile, later: GeneratedFile[]): boolean {
  const own = JSON.stringify(file.changes ?? []);
  return Boolean(file.rootId) && later.some((other) => other.rootId === file.rootId
    && JSON.stringify((other.changes ?? []).slice(0, file.changes?.length ?? 0)) === own);
}

/** 收起时每段最多显示四行，超出的要能展开看全：写回之前得看得到改了什么 */
const isLong = (text: string) => text.length > 90 || text.split("\n").length > 4;

function Change({ change, full }: { change: FileChange; full: boolean }) {
  return (
    <li className={styles.change}>
      <span className={styles.label}>{change.label}</span>
      {change.before && <del className={cx(styles.before, !full && styles.clamped)}>{change.before}</del>}
      {change.after && <ins className={cx(styles.after, !full && styles.clamped)}>{change.after}</ins>}
    </li>
  );
}

/** AI 在用户上传的文件上改出来的版本：改了哪里、下载，桌面端还能写回电脑上的原文件 */
export function EditedFile({ file, children }: { file: GeneratedFile; children: ReactNode }) {
  const { tx } = useI18n();
  const changes = file.changes ?? [];
  const lost = file.lost ?? [];
  const [expanded, setExpanded] = useState(false);
  const [local, setLocal] = useState<LocalFileStatus>({ state: "none" });
  const [working, setWorking] = useState(false);

  // 切回窗口时重新看一眼：用户可能刚在 Word 里改过，或刚把它关掉
  useEffect(() => {
    const bridge = localFiles();
    if (!bridge) return;
    let live = true;
    const check = () => void bridge.status(file.id).then((next) => { if (live) setLocal(next); }).catch(() => undefined);
    check();
    window.addEventListener("focus", check);
    window.addEventListener(CHANGED_EVENT, check);
    return () => {
      live = false;
      window.removeEventListener("focus", check);
      window.removeEventListener(CHANGED_EVENT, check);
    };
  }, [file.id]);

  const run = useCallback(async (action: "writeBack" | "undo") => {
    const bridge = localFiles();
    if (!bridge) return;
    setWorking(true);
    try {
      const next = await bridge[action](file.id);
      setLocal((previous) => ({ path: previous.path, ...next }));
      if (next.state === (action === "writeBack" ? "written" : "ready")) window.dispatchEvent(new Event(CHANGED_EVENT));
    } catch {
      setLocal((previous) => ({ ...previous, state: "failed" }));
    } finally {
      setWorking(false);
    }
  }, [file.id]);

  const shown = expanded ? changes : changes.slice(0, SHOWN);
  const hidden = Math.max(changes.length, file.changeCount ?? 0) - SHOWN;
  const unlisted = (file.changeCount ?? 0) - changes.length;
  const expandable = changes.length > SHOWN || changes.some((change) => isLong(change.before) || isLong(change.after));
  const note = NOTES[local.state];
  const canWrite = local.state === "ready" || local.state === "busy" || local.state === "failed";
  return (
    <div className={styles.card} role="listitem">
      {children}
      {shown.length > 0 && (
        <ul className={styles.changes} aria-label={tx("改动")}>
          {shown.map((change, index) => <Change key={index} change={change} full={expanded} />)}
        </ul>
      )}
      {expanded && unlisted > 0 && <p className={styles.note}>{tx("还有 {count} 处没有列出，请下载后查看。", { count: unlisted })}</p>}
      {expandable && (
        <button type="button" className={styles.more} onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          <ChevronDown size={12} className={cx(expanded && styles.turned)} aria-hidden />
          {expanded ? tx("收起") : hidden > 0 ? tx("还有 {count} 处改动", { count: hidden }) : tx("展开全文")}
        </button>
      )}
      {lost.length > 0 && (
        <p className={styles.note}>
          {tx("原表里的{parts}没能完整保留，所以不能直接写回原文件。请下载后对照原表使用。", { parts: lost.map((part) => tx(part)).join("、") })}
        </p>
      )}
      {local.state !== "none" && (
        <div className={styles.footer}>
          {canWrite && <Button size="sm" variant="secondary" loading={working} onClick={() => void run("writeBack")}>{tx("写回原文件")}</Button>}
          {local.state === "written" && (
            <>
              <span className={styles.done} role="status">{tx("已写回原文件")}</span>
              {local.undoable && <Button size="sm" variant="ghost" loading={working} icon={<Undo2 size={13} aria-hidden />} onClick={() => void run("undo")}>{tx("撤销")}</Button>}
            </>
          )}
          {note
            ? <span className={styles.note} role={canWrite ? "alert" : undefined}>{tx(note)}</span>
            : local.path && <span className={styles.path} title={local.path}><bdi>{local.path}</bdi></span>}
        </div>
      )}
    </div>
  );
}
