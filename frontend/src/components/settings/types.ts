import type { AIConfigStatus } from "@/lib/api/ai-config";
import type { AuthUser } from "@/lib/api/auth";
import type { DataSource } from "@/lib/config";
import type { LocalFilesBridge } from "@/lib/materials/localFiles";
import type { HealthState } from "@/lib/types";

declare global {
  interface Window {
    knowgap?: {
      windowChrome?: { platform: "win32" | "darwin" | "linux" };
      selectFolder: (defaultPath?: string) => Promise<string | null>;
      setTheme?: (theme: "system" | "light" | "dark") => Promise<string>;
      /** 主窗口：快问浮窗请求打开某个对话；未订阅时桌面壳会刷新主窗口 */
      onOpenConversation?: (listener: (conversationId: string) => void) => () => void;
      /** 仅快问浮窗窗口使用 */
      quick?: {
        hide: () => Promise<void>;
        resize: (height: number) => Promise<void>;
        shortcut: () => Promise<string | null>;
        openInMain: (conversationId?: string) => Promise<void>;
        onShown: (listener: () => void) => () => void;
      };
      showMain?: () => void;
      /** 把正在打印的那份页面存成 PDF，位置由用户在系统窗口里选 */
      savePdf?: (name: string) => Promise<{ saved: boolean; error?: string }>;
      /** 上传文件在电脑上的原件：同步新内容、写回修改 */
      localFiles?: LocalFilesBridge;
      setTrayStatus?: (status: { todayCount?: number }) => void;
      getDesktopSettings?: () => Promise<{ closeToTray: boolean; openAtLogin: boolean }>;
      setDesktopSettings?: (
        patch: Partial<{ closeToTray: boolean; openAtLogin: boolean }>,
      ) => Promise<{ closeToTray: boolean; openAtLogin: boolean }>;
    };
  }
}

export type SettingsTab = "general" | "models" | "profile" | "account" | "advanced";

export type ModelSignal =
  | { state: "unknown" }
  | { state: "ok"; at: number }
  | { state: "unavailable"; at: number; detail?: string };

/** 一次真实连接测试的结果；stale 表示期间又开始了新的检查，这次的结果作废。 */
export interface ModelTestResult {
  ok: boolean;
  model?: string;
  error?: string;
  stale?: boolean;
}

export interface SettingsDialogProps {
  source: DataSource;
  /** 已经关掉，正在淡出 */
  leaving?: boolean;
  health: HealthState;
  studentId: string;
  modelSignal: ModelSignal;
  modelError?: string;
  onCheckHealth: () => void;
  onConfigChange: (config: AIConfigStatus, saved: boolean) => void;
  /** 用当前默认模型真实测一次连接 */
  onTestModel?: () => Promise<ModelTestResult>;
  onClose: () => void;
  user?: AuthUser;
  initialTab?: SettingsTab;
  initialGroup?: "about" | "preferences";
  onRename?: (name: string) => Promise<void>;
  onUploadAvatar?: (file: File) => Promise<void>;
  onRemoveAvatar?: () => Promise<void>;
  onRestartOnboarding?: () => Promise<void>;
}

export type AccountPaneProps = Pick<
  SettingsDialogProps,
  "user" | "onRename" | "onUploadAvatar" | "onRemoveAvatar" | "onRestartOnboarding" | "onClose"
> & {
  onOpenPreferences?: () => void;
};

export type ModelsPaneProps = Pick<
  SettingsDialogProps,
  "source" | "health" | "modelSignal" | "onCheckHealth" | "onConfigChange" | "onTestModel"
> & {
  modelError: string;
};
