"use client";

import { useContext, useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import styles from "./EditorDialog.module.css";
import { LeavingContext } from "@/components/ui/Leave";
import { useLeaving } from "@/hooks/useLeaving";

interface EditorDialogProps {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
}

/**
 * 设置页里的「点开才填」卡片：接口地址、模型、密钥、测试和保存都放在里面，
 * 页面本身只留一排服务商卡片和当前状态，不再把一长串输入框铺在页面上。
 */
export function EditorDialog({ open: requested, title, description, onClose, children }: EditorDialogProps) {
  const { tx } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const open = !useContext(LeavingContext) && requested;
  // 很多调用处一关就清空内容；淡出时仍显示关闭前的样子
  const { value: shown } = useLeaving(open && { title, description, children });
  const view = shown ?? { title, description, children };

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-label={view.title}
      onClose={(event) => {
        if (event.target !== dialog.current || dialog.current.open) return;
        onClose();
      }}
      onMouseDown={(event) => { if (event.target === dialog.current) onClose(); }}
    >
      <div className={styles.card}>
        <header className={styles.head}>
          <div>
            <h4>{view.title}</h4>
            {view.description && <p>{view.description}</p>}
          </div>
          <button type="button" className={styles.close} onClick={onClose} aria-label={tx("关闭")}>
            <X size={16} aria-hidden />
          </button>
        </header>
        <div className={styles.body}>{view.children}</div>
      </div>
    </dialog>
  );
}
