"use client";

import { useState, type ComponentProps } from "react";
import { useI18n } from "@/components/LanguageProvider";
import type { Subject } from "@/lib/chat/types";
import { MaterialLibrary } from "../MaterialLibrary";
import { PageLibrary } from "./PageLibrary";
import styles from "./PageLibrary.module.css";

/** 资料库：自己上传的文件，和 AI 写的页面 */
export function ResourceLibrary({ onNotify, ...files }: Omit<ComponentProps<typeof MaterialLibrary>, "tabs"> & {
  subjects: Subject[];
  sidebarOpen: boolean;
  onOpenSidebar: () => void;
  onNotify: ComponentProps<typeof PageLibrary>["onNotify"];
}) {
  const { tx } = useI18n();
  const [tab, setTab] = useState<"files" | "pages">("files");
  const tabs = (
    <div className={styles.tabs} role="group" aria-label={tx("资料分类")}>
      <button type="button" aria-pressed={tab === "files"} onClick={() => setTab("files")}>{tx("文件")}</button>
      <button type="button" aria-pressed={tab === "pages"} onClick={() => setTab("pages")}>{tx("页面")}</button>
    </div>
  );
  return tab === "files" ? <MaterialLibrary {...files} tabs={tabs} /> : (
    <PageLibrary tabs={tabs} subjects={files.subjects} sidebarOpen={files.sidebarOpen} onOpenSidebar={files.onOpenSidebar} onNotify={onNotify} />
  );
}
