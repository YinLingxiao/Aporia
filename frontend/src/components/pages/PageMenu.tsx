"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "@/lib/cx";
import styles from "./PageReader.module.css";

/** 点开的小菜单：点外面、按 Esc 或选完就收起 */
export function PageMenu({ label, icon, text, disabled, children }: {
  label: string;
  icon: ReactNode;
  text?: string;
  disabled?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!anchor.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <span className={styles.menuAnchor} ref={anchor}>
      <button type="button" className={cx(styles.tool, open && styles.toolOn)} aria-label={label} title={label}
        aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen((value) => !value)}>
        {icon}
        {text && <span>{text}</span>}
      </button>
      {open && <div className={styles.menu} role="menu" aria-label={label}>{children(() => setOpen(false))}</div>}
    </span>
  );
}
