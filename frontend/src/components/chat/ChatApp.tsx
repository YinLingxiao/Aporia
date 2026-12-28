"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrandLockup, BrandMark } from "@/components/Brand";
import {
  ChevronRight, CircleAlert, Folder,
  PanelLeftOpen, RotateCcw, X,
} from "lucide-react";
import { useChat } from "@/hooks/useChat";
import { useDismissablePanel } from "@/hooks/useDismissablePanel";
import { useSkillWrites } from "@/hooks/useSkillWrites";
import { useQuickShortcut } from "@/hooks/useQuickShortcut";
import { uploadQueue } from "@/hooks/useUploads";
import { useI18n } from "@/components/LanguageProvider";
import type { HealthState } from "@/lib/types";
import { getAIConfig, testAIConfig, type AIConfigStatus } from "@/lib/api/ai-config";
import { API_BASE_URL, DATA_SOURCE } from "@/lib/config";
import { cx } from "@/lib/cx";
import { toApiError } from "@/lib/api/errors";
import { errorText } from "@/lib/i18n/errors";
import type { Translate } from "@/lib/i18n";
import type { Problem } from "@/lib/types";
import { chatApi } from "@/lib/chat/api";
import { modelSetupIssue } from "@/lib/chat/modelIssue";
import { OPEN_PAGE_EVENT } from "@/lib/chat/pages";
import { whenOutlineReady } from "@/lib/chat/spaceOutline";
import type { SpaceInput, SpaceMaterialDisposition, StudySuggestion, Subject } from "@/lib/chat/types";
import type { AuthUser } from "@/lib/api/auth";
import { applyAppearance, readAppearance } from "@/lib/appearance";
import { useAuth } from "../auth/useAuth";
import { PAGE_COMPOSER_ID, PageReader } from "../pages/PageReader";
import { ResourceLibrary } from "../pages/ResourceLibrary";
import { MaterialPreviewPanel } from "../MaterialPreviewPanel";
import { AssistantIntro } from "./AssistantIntro";
import type { CitationOpenRequest } from "./Markdown";
import type { ModelSignal, ModelTestResult } from "../settings/ModelAccessCard";
import { DesktopBridge } from "../desktop/DesktopBridge";
import { SettingsDialog, type SettingsTab } from "../settings/SettingsDialog";
import { Toaster, useToasts } from "../ui/Toaster";
import { COMPOSER_ID, Composer, ComposerCovered } from "./Composer";
import { OPEN_SETTINGS_EVENT } from "./ModelPicker";
import { ConversationSidebar, type SidebarMode } from "./ConversationSidebar";
import { MemoryDrawer } from "./MemoryDrawer";
import { UpdateIndicator } from "../desktop/UpdateIndicator";
import { MessageList } from "./MessageList";
import { SpaceOutlineMaterialCount } from "./widgets/SpaceOutlineCard";
import { CreateSpaceDialog } from "./CreateSpaceDialog";
import { SpaceSettingsDialog, type SpaceSettingsTab } from "./SpaceSettingsDialog";
import { CoachmarkHost } from "../onboarding/Coachmark";
import { GettingStarted } from "../onboarding/GettingStarted";
import { HelpCenter, type HelpAction } from "../onboarding/HelpCenter";
import { ModelGuide, StartupStatus, Welcome } from "../onboarding/Welcome";
import { CHEATSHEET_OPENED_EVENT, OPEN_SPACE_PANEL_EVENT, cheatsheetSeenKey } from "../onboarding/coach";
import { SpacesPage } from "./SpacesPage";
import { LearnHome } from "../learn/LearnHome";
import { AgendaPage } from "../agenda/AgendaPage";
import { ReminderScheduler } from "../agenda/ReminderScheduler";
import { ScheduleDialog, blankSchedule } from "../schedules/ScheduleDialog";
import { ScheduleList } from "../schedules/ScheduleList";
import { useSchedules } from "@/hooks/useSchedules";
import { OPEN_SCHEDULE_EVENT, schedulesApi, type Schedule, type ScheduleFields } from "@/lib/chat/schedules";
import { TaskComposer } from "../agenda/TaskComposer";
import { OPEN_AGENDA_EVENT } from "./AgendaToolCard";
import { SubjectPage, rememberSpacePanel } from "./SubjectPage";
import { SubjectPicker } from "./SubjectPicker";
import { TodayPanel } from "../home/TodayPanel";
import todayStyles from "../home/TodayPanel.module.css";
import previewStyles from "../MaterialPreviewPanel.module.css";
import styles from "./ChatApp.module.css";
import { useLeaving } from "@/hooks/useLeaving";
import { Leave } from "@/components/ui/Leave";

const NARROW = "(max-width: 860px)";
/** 侧栏、主线、右侧面板三栏并排至少要这么宽，再窄就先收起侧栏 */
const THREE_COLUMNS = "(min-width: 1080px)";
function viewKey(userId: string) {
  return `${userId}:knowgap.chat.view.v1:${API_BASE_URL}`;
}

function sidebarModeKey(userId: string) {
  return `${userId}:knowgap.sidebar.mode.v1`;
}

function readSidebarMode(userId: string): SidebarMode | null {
  try {
    const saved = localStorage.getItem(sidebarModeKey(userId));
    return saved === "learn" || saved === "chat" || saved === "assistant" ? saved : null;
  } catch {
    return null;
  }
}

/** 主区域显示什么：对话、助理、学习空间总览、某个学习空间，或通用资料 */
type View = { type: "chat" } | { type: "assistant" } | { type: "learn" } | { type: "subject"; id: string } | { type: "materials" } | { type: "spaces" } | { type: "agenda" };

function readView(userId: string): View {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(viewKey(userId)) ?? "null");
    if (parsed && typeof parsed === "object" && "type" in parsed) {
      if (parsed.type === "subject" && "id" in parsed && typeof parsed.id === "string") return { type: "subject", id: parsed.id };
      if (parsed.type === "assistant") return { type: "assistant" };
      if (parsed.type === "materials") return { type: "materials" };
      if (parsed.type === "spaces") return { type: "spaces" };
      if (parsed.type === "agenda") return { type: "agenda" };
      if (parsed.type === "learn") return { type: "learn" };
    }
  } catch { /* unavailable storage falls back to the chat view */ }
  return { type: "chat" };
}

function greeting(t: Translate, name: string, hour = new Date().getHours()): string {
  if (hour < 5) return t("chat.greeting.late", { name });
  if (hour < 11) return t("chat.greeting.morning", { name });
  if (hour < 13) return t("chat.greeting.noon", { name });
  if (hour < 18) return t("chat.greeting.afternoon", { name });
  return t("chat.greeting.evening", { name });
}

function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

function AuthenticatedChat({ user, onRename, onUploadAvatar, onRemoveAvatar }: {
  user: AuthUser;
  onRename: (name: string) => Promise<void>;
  onUploadAvatar: (file: File) => Promise<void>;
  onRemoveAvatar: () => Promise<void>;
}) {
  const { lang, t, tx } = useI18n();
  const quickShortcut = useQuickShortcut();
  const { toasts, push, dismiss } = useToasts();
  const chat = useChat(push, user.id);
  // 后台上传：传完刷新空间列表（资料数），失败弹一条提示——用户可能已经去了别的页面
  const loadSubjectsRef = useRef(chat.loadSubjects);
  loadSubjectsRef.current = chat.loadSubjects;
  useEffect(() => uploadQueue.watch((event) => {
    if (event.type === "done") void loadSubjectsRef.current(event);
    else push({ tone: "error", title: t("chat.uploadFailed", { name: event.job.name }), description: event.job.error ?? undefined });
  }), [push, t]);
  const [narrow, setNarrow] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [roomy, setRoomy] = useState(true);
  const [panelDocked, setPanelDocked] = useState(false);
  /** 侧栏是因为窗口不够宽被自动收起的：有地方了要还原，用户自己收起的不动 */
  const autoHidden = useRef(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const memoryPanelRef = useRef<HTMLElement>(null);
  useDismissablePanel(memoryOpen, memoryPanelRef, () => setMemoryOpen(false));
  const [memoryFocus, setMemoryFocus] = useState<string[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [settingsGroup, setSettingsGroup] = useState<"about" | "preferences">();
  const openSettings = useCallback((tab: SettingsTab = "general", group?: "about" | "preferences") => {
    setSettingsTab(tab);
    setSettingsGroup(group);
    setSettingsOpen(true);
  }, []);
  useEffect(() => {
    const onOpen = (event: Event) => {
      const tab = (event as CustomEvent<{ tab?: SettingsTab }>).detail?.tab;
      openSettings(tab ?? "models");
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, [openSettings]);
  const [view, setViewState] = useState<View>({ type: "chat" });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [assistantLoading, setAssistantLoading] = useState(false);
  const [assistantError, setAssistantError] = useState("");
  const assistantMountedRef = useRef(true);
  useEffect(() => {
    assistantMountedRef.current = true;
    return () => { assistantMountedRef.current = false; };
  }, []);
  const assistantAttemptedRef = useRef(false);
  const assistantRequest = useRef(0);
  const starterBusy = useRef(false);
  const [citationPreview, setCitationPreview] = useState<{ conversationId: string; request: CitationOpenRequest } | null>(null);
  const [sidebarMode, setSidebarModeState] = useState<SidebarMode>("chat");
  const [spaceDialog, setSpaceDialog] = useState<null | { editId?: string; tab?: SpaceSettingsTab }>(null);
  const [viewRestored, setViewRestored] = useState(false);
  const [health, setHealth] = useState<HealthState>("checking");
  const [modelConfigured, setModelConfigured] = useState<boolean | null>(null);
  const [modelError, setModelError] = useState("");
  const [modelChecking, setModelChecking] = useState(true);
  const needsModelTest = useRef(false);
  const modelCheckSeq = useRef(0);
  const [gate, setGate] = useState<"checking" | "welcome" | "app">("checking");
  const [helpOpen, setHelpOpen] = useState(false);
  const [welcomeBusy, setWelcomeBusy] = useState(false);
  const [welcomeError, setWelcomeError] = useState("");
  const [hiddenModelFail, setHiddenModelFail] = useState<string | null>(null);
  /** 用户从引导卡片去接模型：接好后把刚才失败的那次自动重发 */
  const resumeAfterModel = useRef(false);
  const retryFailedRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const query = window.matchMedia(NARROW);
    const apply = () => {
      setNarrow(query.matches);
      setSidebarOpen(!query.matches);
    };
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);

  useEffect(() => {
    const query = window.matchMedia(THREE_COLUMNS);
    const apply = () => setRoomy(query.matches);
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);

  const crowded = !narrow && !roomy && panelDocked;
  useEffect(() => {
    // 只在变挤、变宽的那一下动侧栏，中途用户手动展开或收起都算数
    if (crowded) {
      setSidebarOpen((open) => {
        autoHidden.current = open;
        return false;
      });
    } else if (autoHidden.current) {
      autoHidden.current = false;
      setSidebarOpen(true);
    }
  }, [crowded]);

  useEffect(() => {
    applyAppearance(readAppearance(user.id));
  }, [user.id]);

  const checkHealth = useCallback(async () => {
    setHealth("checking");
    try {
      const response = await fetch(`${API_BASE_URL}/health`, { cache: "no-store" });
      setHealth(response.ok ? "online" : "offline");
    } catch {
      setHealth("offline");
    }
  }, []);

  const checkModel = useCallback(async (options?: {
    fromSave?: boolean;
    forceTest?: boolean;
    closeOnSuccess?: boolean;
  }): Promise<ModelTestResult> => {
    const fromSave = options?.fromSave ?? false;
    const forceTest = options?.forceTest ?? false;
    const closeOnSuccess = options?.closeOnSuccess ?? (fromSave && !forceTest);
    const seq = ++modelCheckSeq.current;
    setModelChecking(true);
    setModelError("");
    try {
      const config = await getAIConfig();
      if (seq !== modelCheckSeq.current) return { ok: false, stale: true };
      if (!config.configured) {
        needsModelTest.current = true;
        setModelConfigured(false);
        const error = tx("默认模型还不可用。请确认服务商已启用，并且密钥或 ChatGPT 套餐已授权。");
        if (fromSave || forceTest) setModelError(error);
        return { ok: false, error };
      }
      if (forceTest || needsModelTest.current) {
        const result = await testAIConfig({
          baseUrl: config.baseUrl, model: config.model, apiKey: "",
          authMode: config.authMode, projectId: config.projectId, location: config.location,
        });
        if (seq !== modelCheckSeq.current) return { ok: false, stale: true };
        needsModelTest.current = false;
        setModelConfigured(true);
        if (closeOnSuccess) setSettingsOpen(false);
        return { ok: true, model: result.model || config.model };
      }
      setModelConfigured(true);
      return { ok: true, model: config.model };
    } catch (error: unknown) {
      if (seq !== modelCheckSeq.current) return { ok: false, stale: true };
      // 测过失败后，下一次检查（含首页「重试」）必须重新测，不能只看配置在不在就算可用。
      if (forceTest) needsModelTest.current = true;
      const message = error instanceof Error && error.message ? error.message : tx("无法确认模型连接，请检查后端是否启动、模型配置是否可用，然后重试。");
      setModelError(message);
      return { ok: false, error: message };
    } finally {
      if (seq === modelCheckSeq.current) setModelChecking(false);
    }
  }, [tx]);

  const testModel = useCallback(
    () => checkModel({ fromSave: true, forceTest: true, closeOnSuccess: false }),
    [checkModel],
  );

  useEffect(() => {
    void checkHealth();
    void checkModel();
  }, [checkHealth, checkModel]);

  const closeOverlays = useCallback(() => {
    if (narrow) setSidebarOpen(false);
  }, [narrow]);

  const setSidebarMode = useCallback((next: SidebarMode) => {
    setSidebarModeState(next);
    try {
      localStorage.setItem(sidebarModeKey(user.id), next);
    } catch { /* 存储不可用时只影响本次 */ }
  }, [user.id]);

  const resetChatMode = chat.setMode;
  const subjectViewId = view.type === "subject" ? view.id : null;
  useEffect(() => {
    resetChatMode(null);
  }, [resetChatMode, view.type, subjectViewId]);

  /** 正打开着读的页面，盖在主区域上；底下的界面不动，关掉就回到原处 */
  const [openedPage, setOpenedPage] = useState<{ id: string; from: Element | null } | null>(null);
  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (id) setOpenedPage({ id, from: document.activeElement });
    };
    window.addEventListener(OPEN_PAGE_EVENT, open);
    return () => window.removeEventListener(OPEN_PAGE_EVENT, open);
  }, []);
  const closePage = useCallback(() => {
    const from = openedPage?.from;
    setOpenedPage(null);
    // 等底下的界面恢复可用，再把焦点还给刚才点的那张卡片
    if (from instanceof HTMLElement) window.setTimeout(() => from.focus({ preventScroll: true }), 0);
  }, [openedPage]);

  const setView = useCallback((next: View) => {
    setOpenedPage(null);
    setCitationPreview(null);
    setViewState(next);
    // 侧栏模式跟着主区域走；资料/日程是公共入口，保持当前模式
    if (next.type === "learn" || next.type === "subject" || next.type === "spaces") setSidebarMode("learn");
    else if (next.type === "chat" || next.type === "assistant") setSidebarMode(next.type);
    try {
      localStorage.setItem(viewKey(user.id), JSON.stringify(next));
    } catch { /* per-viewer convenience only */ }
  }, [setSidebarMode, user.id]);

  const { openConversation, openAssistant: fetchAssistant } = chat;
  const loadAssistant = useCallback(async () => {
    const request = ++assistantRequest.current;
    const current = () => assistantMountedRef.current && assistantRequest.current === request;
    setAssistantLoading(true);
    setAssistantError("");
    try {
      await fetchAssistant(() => assistantMountedRef.current && viewRef.current.type === "assistant");
    } catch (error) {
      if (current()) setAssistantError(errorText(toApiError(error), t, lang));
    } finally {
      if (current()) setAssistantLoading(false);
    }
  }, [fetchAssistant, lang, t]);

  const openAssistant = useCallback(() => {
    assistantAttemptedRef.current = true;
    setView({ type: "assistant" });
    closeOverlays();
    void loadAssistant();
  }, [closeOverlays, loadAssistant, setView]);

  const { streams: chatStreams, loadConversation: reloadConversation } = chat;
  const assistantKnown = chat.assistantConversation?.id ?? null;
  const schedules = useSchedules({
    enabled: DATA_SOURCE === "api" && gate === "app",
    open: view.type === "assistant" && !openedPage,
    onActivity: useCallback(() => {
      if (assistantKnown && !chatStreams[assistantKnown]) void reloadConversation(assistantKnown);
    }, [assistantKnown, chatStreams, reloadConversation]),
    onOpenAssistant: openAssistant,
  });
  /** 正在新建或修改的定时任务 */
  const [scheduleDialog, setScheduleDialog] = useState<{ item: Schedule | null; initial: ScheduleFields } | null>(null);
  const scheduleExit = useLeaving(scheduleDialog);
  const refreshSchedules = schedules.refresh;
  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      void schedulesApi.list().then((items) => {
        const item = items.find((one) => one.id === id);
        if (item) setScheduleDialog({ item, initial: item });
        else push({ tone: "error", title: tx("这个定时任务已经删掉了。") });
      }).catch((error) => push({ tone: "error", title: errorText(toApiError(error), t, lang) }));
    };
    window.addEventListener(OPEN_SCHEDULE_EVENT, open);
    return () => window.removeEventListener(OPEN_SCHEDULE_EVENT, open);
  }, [lang, push, t, tx]);
  const changeSchedule = useCallback(async (action: Promise<unknown>, failed: string) => {
    try {
      await action;
    } catch (error) {
      push({ tone: "error", title: tx(failed), description: errorText(toApiError(error), t, lang) });
    }
    void refreshSchedules();
  }, [lang, push, refreshSchedules, t, tx]);

  const handleReviewSuggestion = useCallback(async (item: StudySuggestion) => {
    const prompt = tx("我想复习「{topic}」，先出一道小题看看我卡在哪", { topic: item.topic });
    const inList = (list: Subject[] | null | undefined) => list?.find((s) => s.id === item.subjectId);
    // 刚启动时空间列表可能还没到，先确认一次，别误当成空间已删除
    const subject = item.subjectId ? inList(chat.subjects) ?? inList(await chat.loadSubjects()) : null;
    if (subject?.mainConversationId) {
      // 窄屏上次打开的面板会盖住主线，先收起
      if (narrow) rememberSpacePanel(subject.id, null);
      setView({ type: "subject", id: subject.id });
      closeOverlays();
      chat.openConversation(subject.mainConversationId);
      // 发送失败时把这句话留在输入框里，「重试」才有内容可发
      if (!await chat.sendTo(subject.mainConversationId, prompt)) chat.setDraftFor(subject.mainConversationId, prompt);
      return;
    }
    setView({ type: "chat" });
    chat.newChat();
    chat.setDraftFor("new", prompt);
    closeOverlays();
    window.setTimeout(() => document.getElementById(COMPOSER_ID)?.focus(), 0);
  }, [chat, closeOverlays, narrow, setView, tx]);

  const openSpace = useCallback((id: string) => {
    setView({ type: "subject", id });
  }, [setView]);

  function startNewChat() {
    setView({ type: "chat" });
    chat.newChat();
    closeOverlays();
  }

  function handleSidebarModeChange(next: SidebarMode) {
    setOpenedPage(null);
    if (next === "assistant") {
      if (view.type !== "assistant") openAssistant();
      return;
    }
    // 在日程、资料页时再点原来那项：回到那一栏，正在看的对话和草稿都不动
    if (next === sidebarMode && next === "chat") {
      setView({ type: "chat" });
      return;
    }
    if (next === "chat") startNewChat();
    else setView({ type: "learn" });
  }

  useEffect(() => {
    const saved = readView(user.id);
    if (saved.type !== "chat") setViewState(saved);
    const savedMode = readSidebarMode(user.id);
    setSidebarModeState(saved.type === "learn" || saved.type === "assistant" ? saved.type
      : savedMode ?? (saved.type === "subject" || saved.type === "spaces" ? "learn" : "chat"));
    setViewRestored(true);
  }, [user.id]);

  // 助理会成为当前对话；从日程、资料等页面返回聊天时，要回到助理页，不能按普通对话打开
  const activeIsAssistant = chat.activeConversation?.kind === "assistant";
  useEffect(() => {
    if (viewRestored && view.type === "chat" && activeIsAssistant) setView({ type: "assistant" });
  }, [activeIsAssistant, setView, view.type, viewRestored]);

  useEffect(() => {
    if (!viewRestored || gate !== "app" || view.type !== "assistant") return;
    if (chat.assistantConversation || assistantLoading || assistantAttemptedRef.current) return;
    assistantAttemptedRef.current = true;
    void loadAssistant();
  }, [assistantLoading, chat.assistantConversation, gate, loadAssistant, view.type, viewRestored]);

  useEffect(() => {
    const mark = () => localStorage.setItem(cheatsheetSeenKey(user.id), "1");
    window.addEventListener(CHEATSHEET_OPENED_EVENT, mark);
    return () => window.removeEventListener(CHEATSHEET_OPENED_EVENT, mark);
  }, [user.id]);

  /** 首次对话：接着欢迎页往下聊，也用气泡 */
  const [interviewId, setInterviewId] = useState<string | null>(null);
  const checkOnboarding = useCallback(async () => {
    setWelcomeError("");
    try {
      const status = await chatApi.onboardingStatus();
      setInterviewId(status.conversationId);
      setGate(status.status === "not_started" ? "welcome" : "app");
    } catch {
      setWelcomeError(tx("无法读取学习进度，请检查后端是否启动，然后重试。"));
    }
  }, [tx, user.id]);

  useEffect(() => {
    if (DATA_SOURCE === "api") void checkOnboarding();
  }, [checkOnboarding]);

  const enterSpace = useCallback(async (subjectId: string, conversationId: string, opener?: string) => {
    await chat.loadSubjects();
    setView({ type: "subject", id: subjectId });
    setGate("app");
    if (!narrow) setSidebarOpen(true);
    await chat.openConversation(conversationId);
    if (opener) await chat.sendTo(conversationId, opener);
  }, [chat, narrow, setView]);

  const startOnboardingChat = useCallback(async (restart = false) => {
    if (welcomeBusy) return;
    setWelcomeBusy(true);
    setWelcomeError("");
    try {
      const started = await chatApi.startOnboarding(restart);
      setInterviewId(started.conversationId);
      await chat.refreshList();
      setView({ type: "chat" });
      setGate("app");
      if (!narrow) setSidebarOpen(true);
      await chat.openConversation(started.conversationId);
    } catch (error) {
      const message = error instanceof Error ? error.message : tx("没能开启首次对话，请重试。");
      setWelcomeError(message);
      if (restart) throw new Error(message);
    } finally {
      setWelcomeBusy(false);
    }
  }, [chat, narrow, setView, tx, welcomeBusy]);

  const browseDemo = useCallback(async () => {
    if (welcomeBusy) return;
    setWelcomeBusy(true);
    setWelcomeError("");
    try {
      const seeded = await chatApi.seedDemo();
      await chatApi.ackOnboarding();
      await enterSpace(seeded.subjectId, seeded.conversationId);
    } catch (error) {
      setWelcomeError(error instanceof Error ? error.message : tx("演示空间没能打开，请重试。"));
    } finally {
      setWelcomeBusy(false);
    }
  }, [enterSpace, tx, welcomeBusy]);

  const skipWelcome = useCallback(async () => {
    if (welcomeBusy) return;
    setWelcomeBusy(true);
    setWelcomeError("");
    try {
      await chatApi.skipOnboarding();
      setGate("app");
      if (!narrow) setSidebarOpen(true);
    } catch (error) {
      setWelcomeError(error instanceof Error ? error.message : tx("跳过失败，请重试。"));
    } finally {
      setWelcomeBusy(false);
    }
  }, [narrow, tx, welcomeBusy]);

  const subjectMissing = view.type === "subject" && viewRestored && !chat.listLoading
    && !chat.subjects.some((subject) => subject.id === view.id);
  useEffect(() => {
    if (!subjectMissing) return;
    const timer = window.setTimeout(() => setView({ type: "chat" }), 1500);
    return () => window.clearTimeout(timer);
  }, [subjectMissing, setView]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (narrow) setSidebarOpen(false);
        return;
      }
      if (modelConfigured !== true || gate !== "app" || settingsOpen || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (event.key === "/") {
        event.preventDefault();
        (document.getElementById(PAGE_COMPOSER_ID) ?? document.getElementById(COMPOSER_ID))?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [narrow, settingsOpen, modelConfigured, gate]);

  const problemsById = useMemo(
    () => Object.fromEntries(chat.problems.map((problem) => [problem.id, problem])) as Record<string, Problem>,
    [chat.problems],
  );
  const memoriesById = useMemo(() => Object.fromEntries(chat.memories.map((memory) => [memory.id, memory])), [chat.memories]);
  const subjectNames = useMemo(
    () => Object.fromEntries(chat.subjects.map((subject) => [subject.id, subject.name])) as Record<string, string>,
    [chat.subjects],
  );
  const settingsSubject = spaceDialog?.editId ? chat.subjects.find((item) => item.id === spaceDialog.editId) ?? null : null;
  const settingsExit = useLeaving(settingsOpen);
  const memoryExit = useLeaving(memoryOpen);
  const createSpaceExit = useLeaving(spaceDialog && !spaceDialog.editId);
  const spaceSettingsExit = useLeaving(settingsSubject && { subject: settingsSubject, tab: spaceDialog?.tab });
  const spaceSettings = spaceSettingsExit.value?.subject;
  const conversationTitles = useMemo(
    () => Object.fromEntries(chat.conversations.map((item) => [item.id, item.title])),
    [chat.conversations],
  );
  const generatingIds = useMemo(
    () => Object.entries(chat.streams).filter(([, handle]) => handle.phase !== "analyzing").map(([id]) => id),
    [chat.streams],
  );

  const recentSpaces = useMemo(
    () => [...chat.subjects]
      .sort((a, b) => (b.progress.lastStudiedAt ?? b.updatedAt).localeCompare(a.progress.lastStudiedAt ?? a.updatedAt))
      .slice(0, 3),
    [chat.subjects],
  );

  const messages = chat.activeThread?.messages ?? [];
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant" && message.kind === "text");
  const signalAt = lastAssistant ? Date.parse(lastAssistant.createdAt) : 0;
  const modelSignal: ModelSignal = lastAssistant?.status === "failed"
    ? { state: "unavailable", at: signalAt, detail: lastAssistant.error ?? undefined }
    : lastAssistant?.status === "complete" ? { state: "ok", at: signalAt } : { state: "unknown" };

  const handleConfigChange = useCallback((config: AIConfigStatus, saved: boolean) => {
    if (!config.configured) {
      needsModelTest.current = true;
      setModelConfigured(false);
    } else if (saved) {
      void checkModel({ fromSave: true });
    }
  }, [checkModel]);

  useEffect(() => {
    if (!resumeAfterModel.current || settingsOpen || modelChecking || modelError || modelConfigured !== true) return;
    resumeAfterModel.current = false;
    retryFailedRef.current();
  }, [modelChecking, modelConfigured, modelError, settingsOpen]);

  const openMemories = (ids: string[] = []) => {
    setMemoryFocus(ids);
    setMemoryOpen(true);
    void chat.loadMemories();
  };

  const openCitationPreview = useCallback((request: CitationOpenRequest) => {
    if (chat.activeId) setCitationPreview({ conversationId: chat.activeId, request });
  }, [chat.activeId]);
  const assistantChatId = chat.assistantConversation?.id;
  const openAssistantCitation = useCallback((request: CitationOpenRequest) => {
    if (assistantChatId) setCitationPreview({ conversationId: assistantChatId, request });
  }, [assistantChatId]);

  const showConversation = (id: string) => {
    setView({ type: "chat" });
    openConversation(id);
    closeOverlays();
  };
  /** 从页面回到它所在的对话：助理、学习空间的主线或支线、普通对话 */
  const showPageConversation = (id: string, subjectId: string | null) => {
    if (id === assistantChatId) { openAssistant(); return; }
    const space = subjectId ? chat.subjects.find((subject) => subject.id === subjectId) : null;
    if (!space) { showConversation(id); return; }
    rememberSpacePanel(space.id, id === space.mainConversationId ? null : id);
    openSpace(space.id);
    closeOverlays();
  };
  // AI 回复里「已加入日程」卡片的「在日程中查看」
  useEffect(() => {
    const open = () => { setView({ type: "agenda" }); closeOverlays(); };
    window.addEventListener(OPEN_AGENDA_EVENT, open);
    return () => window.removeEventListener(OPEN_AGENDA_EVENT, open);
  });
  // 桌面端 Spotlight 快问浮窗「在主窗口打开」：主进程把对话 id 发到这里
  const showConversationRef = useRef(showConversation);
  showConversationRef.current = showConversation;
  useEffect(() => window.knowgap?.onOpenConversation?.((id) => showConversationRef.current(id)), []);

  const outlineRequests = useRef(new Map<string, () => void>());
  const liveStreams = useRef(chat.streams);
  liveStreams.current = chat.streams;
  const { loadConversation } = chat;
  const requestOutline = useCallback((subject: Subject) => {
    const mainId = subject.mainConversationId;
    const requests = outlineRequests.current;
    if (!mainId || modelConfigured !== true || requests.has(subject.id)) return;
    const cancel = whenOutlineReady(uploadQueue, subject.id, () => {
      void chatApi.generateSpaceOutline(subject.id, lang).then(() => {
        if (requests.has(subject.id) && !liveStreams.current[mainId]) void loadConversation(mainId);
      }).catch(() => requests.delete(subject.id));
    });
    requests.set(subject.id, cancel);
  }, [lang, loadConversation, modelConfigured]);

  const pageSubject = view.type === "subject" ? chat.subjects.find((subject) => subject.id === view.id) ?? null : null;
  const mainSubjectId = view.type === "chat" && chat.activeConversation?.kind === "main" ? chat.activeConversation.subjectId : null;
  const outlineSubject = pageSubject ?? chat.subjects.find((subject) => subject.id === mainSubjectId);
  useEffect(() => {
    if (DATA_SOURCE !== "api" || gate !== "app" || !outlineSubject) return;
    requestOutline(outlineSubject);
  }, [gate, outlineSubject, requestOutline]);
  useEffect(() => uploadQueue.watch(({ job }) => {
    const subject = chat.subjects.find((item) => item.id === job.subjectId);
    if (subject) requestOutline(subject);
  }), [chat.subjects, requestOutline]);
  useEffect(() => {
    const requests = outlineRequests.current;
    return () => {
      requests.forEach((cancel) => cancel());
      requests.clear();
    };
  }, []);

  useSkillWrites(gate === "app" && DATA_SOURCE === "api", chat.addSkillWrites);

  if (DATA_SOURCE !== "api") {
    return (
      <div className={styles.mockNotice}>
        <h1>{t("chat.mockTitle")}</h1>
        <p>
          {t("chat.mockBefore")}<code>frontend/.env.local</code>{t("chat.mockMiddle")}<code>NEXT_PUBLIC_DATA_SOURCE=api</code>{t("chat.mockAfter")}
        </p>
      </div>
    );
  }

  const phase = chat.activeStream?.phase ?? null;
  const assistantConv = chat.assistantConversation;
  const assistantId = assistantConv?.id ?? null;
  const assistantThread = assistantId ? chat.messagesFor(assistantId) : null;
  const assistantPhase = assistantId ? chat.streamFor(assistantId)?.phase ?? null : null;
  const materialsOpen = view.type === "materials";
  const deleteSpace = async (id: string, materials?: SpaceMaterialDisposition) => {
    const ok = await chat.deleteSubject(id, materials);
    if (ok) {
      setSpaceDialog(null);
      if (view.type === "subject" && view.id === id) setView({ type: "spaces" });
    }
    return ok;
  };
  const contextSubjectId = view.type === "subject"
    ? view.id
    : view.type === "assistant"
      ? null
      : chat.activeId ? chat.activeConversation?.subjectId ?? null : chat.draftSubjectId;
  const contextSubjectName = contextSubjectId ? subjectNames[contextSubjectId] ?? null : null;
  // 首页开始输入后只留问候和输入框
  const composing = chat.draft.length > 0;
  const title = chat.activeConversation?.title ?? (chat.activeId ? t("chat.loading") : t("chat.newChat"));
  const thread = chat.activeThread;
  const spaceMainId = pageSubject?.mainConversationId ?? null;
  const spaceMessages = spaceMainId ? chat.messagesFor(spaceMainId)?.messages ?? [] : [];
  const assistantMessages = assistantThread?.messages ?? [];
  const failure = chat.sendFailure && chat.sendFailure.conversationId === chat.activeId ? chat.sendFailure : null;
  const assistantFailure = view.type === "assistant" && assistantId && chat.sendFailure?.conversationId === assistantId
    ? chat.sendFailure : null;
  const blankFailure = chat.sendFailure && !chat.activeId ? chat.sendFailure : null;
  const spaceFailure = spaceMainId && chat.sendFailure?.conversationId === spaceMainId ? chat.sendFailure : null;
  const shownFailure = view.type === "assistant" ? assistantFailure : failure ?? blankFailure ?? spaceFailure;
  const watched = view.type === "subject" ? spaceMessages : view.type === "assistant" ? assistantMessages : messages;
  const latestAssistant = [...watched].reverse().find((message) => message.role === "assistant");
  const failedReply = latestAssistant?.status === "failed" && modelSetupIssue(latestAssistant.error)
    && hiddenModelFail !== latestAssistant.id ? latestAssistant : null;
  const replyGap = !shownFailure ? failedReply : null;
  const failureMessage = shownFailure ? errorText(shownFailure.error, t, lang) : replyGap?.error ?? "";
  const needsModel = shownFailure ? modelSetupIssue(shownFailure.error.message) : Boolean(replyGap);
  const retryFailed = () => {
    if (replyGap) void chat.regenerate(replyGap.conversationId);
    else if (view.type === "assistant" && assistantId) void chat.sendTo(assistantId, chat.draftFor(assistantId), false, null, chat.quoteFor(assistantId));
    else if (shownFailure) void chat.sendMessage(undefined, view.type === "chat" ? chat.mode : null);
  };
  retryFailedRef.current = retryFailed;
  const dismissFailure = () => {
    if (replyGap) setHiddenModelFail(replyGap.id);
    chat.dismissSendFailure();
  };
  const modelBanner = modelConfigured === false && !needsModel ? (
    <div className={styles.modelBanner} role="status">
      <span>{t("chat.modelMissing")}</span>
      <button type="button" onClick={() => openSettings("models")}>{t("chat.goSettings")}</button>
    </div>
  ) : null;
  const failureBar = needsModel ? (
    <div className={styles.modelGuide}>
      <ModelGuide
        detail={failureMessage}
        onConnect={() => {
          resumeAfterModel.current = true;
          openSettings("models");
        }}
        onRetry={retryFailed}
        onDismiss={dismissFailure}
      />
    </div>
  ) : (shownFailure || replyGap) && (
    <div className={styles.sendFailure} role="alert">
      <CircleAlert size={14} aria-hidden />
      <span className={styles.sendFailureText}>
        {t("chat.sendFailed")}{failureMessage}
        {shownFailure && shownFailure.error.kind !== "conflict" && t("chat.sendInputKept")}
      </span>
      {shownFailure?.error.kind === "conflict" && chat.activeId ? (
        <button onClick={() => { chat.dismissSendFailure(); void chat.loadConversation(chat.activeId!); }}>{t("chat.refreshConversation")}</button>
      ) : (
        <button onClick={retryFailed}>{t("common.retry")}</button>
      )}
      <button
        className={styles.dismiss}
        onClick={dismissFailure}
        aria-label={t("chat.dismissNotice")}
      >
        <X size={13} />
      </button>
    </div>
  );

  // 不设模型关卡：没接模型也能进引导和应用，调用失败时再由 ModelGuide 带用户去接
  const appBlocked = gate !== "app";

  return (
    <SpaceOutlineMaterialCount.Provider value={outlineSubject?.materialCount ?? 0}>
    <div className={cx(styles.app, (appBlocked || !sidebarOpen) && styles.sidebarClosed, narrow && styles.narrow)} data-coachmark="spotlight">
      <CoachmarkHost userId={user.id} enabled={!appBlocked} />
      <ReminderScheduler userId={user.id} subjects={chat.subjects} />
      <DesktopBridge />
      {narrow && (
        <button
          className={cx(styles.backdrop, sidebarOpen && styles.backdropOpen)}
          aria-label={t("chat.closeSidebar")}
          tabIndex={sidebarOpen ? 0 : -1}
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <aside className={styles.sidebar} aria-hidden={appBlocked || !sidebarOpen || undefined} inert={appBlocked || !sidebarOpen || undefined}>
        <div className={styles.sidebarInner}>
          <ConversationSidebar
            conversations={chat.conversations}
            loading={chat.listLoading}
            error={chat.listError}
            subjects={chat.subjects}
            activeId={view.type === "chat" ? chat.activeId : null}
            activeSubjectId={view.type === "subject" ? view.id : null}
            generatingIds={generatingIds}
            modelIssue={modelConfigured === false}
            materialsActive={materialsOpen}
            onNewChat={startNewChat}
            onOpen={showConversation}
            onOpenSubject={(id) => { openSpace(id); closeOverlays(); }}
            onOpenThread={(subjectId, threadId) => {
              rememberSpacePanel(subjectId, threadId);
              openSpace(subjectId);
              closeOverlays();
            }}
            onOpenSpaces={() => { setView({ type: "spaces" }); closeOverlays(); }}
            onCreateSpace={() => setSpaceDialog({})}
            spacesActive={view.type === "spaces"}
            onOpenAgenda={() => { setView({ type: "agenda" }); closeOverlays(); }}
            agendaActive={view.type === "agenda"}
            onRename={chat.renameConversation}
            onDelete={chat.deleteConversation}
            onRetry={() => void chat.refreshList()}
            onOpenMaterials={() => { setView({ type: "materials" }); closeOverlays(); }}
            onOpenSettings={(tab) => { openSettings(tab ?? (modelConfigured === false ? "models" : "general")); closeOverlays(); }}
            onOpenHelp={() => setHelpOpen((open) => !open)}
            helpOpen={helpOpen}
            onCollapse={() => setSidebarOpen(false)}
            displayName={user.displayName}
            avatarText={user.avatarText}
            avatarUrl={user.avatarUrl}
            mode={sidebarMode}
            onModeChange={handleSidebarModeChange}
            assistantUnread={schedules.unread}
            onNewSchedule={() => setScheduleDialog({ item: null, initial: blankSchedule() })}
            schedules={(
              <ScheduleList
                items={schedules.items}
                onOpen={(item) => setScheduleDialog({ item, initial: item })}
                onExample={(initial) => setScheduleDialog({ item: null, initial })}
                onRun={(item) => {
                  if (view.type !== "assistant") openAssistant();
                  else closeOverlays();
                  void changeSchedule(schedulesApi.run(item.id), "没能运行");
                }}
                onToggle={(item) => void changeSchedule(schedulesApi.update(item.id, { enabled: !item.enabled }), "没能改动定时任务")}
              />
            )}
          />
        </div>
      </aside>

      <main className={styles.main}>
        <ComposerCovered.Provider value={Boolean(openedPage)}>
        <div className={styles.view} inert={Boolean(openedPage)}>
        {gate === "checking" ? (
          <StartupStatus
            error={welcomeError}
            onRetry={() => { void checkModel(); void checkOnboarding(); }}
          />
        ) : gate !== "app" ? (
          <Welcome
            user={user}
            source={DATA_SOURCE}
            health={health}
            modelSignal={modelSignal}
            modelConfigured={modelConfigured}
            modelError={modelError}
            busy={welcomeBusy}
            error={welcomeError}
            onCheckHealth={() => void checkHealth()}
            onConfigChange={handleConfigChange}
            onTestModel={testModel}
            onRename={onRename}
            onUploadAvatar={onUploadAvatar}
            onRemoveAvatar={onRemoveAvatar}
            onStartInterview={() => void startOnboardingChat(false)}
            onDemo={() => void browseDemo()}
            onSkip={() => void skipWelcome()}
          />
        ) : materialsOpen ? (
          <ResourceLibrary
            onNotify={push}
            enabled
            unassigned
            subjects={chat.subjects}
            onChange={() => void chat.loadSubjects()}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onBack={() => setView({ type: "chat" })}
          />
        ) : view.type === "assistant" ? (
          // key：和普通对话同一层外壳，不区分就不会重播页面淡入
          <div key="assistant" className={previewStyles.citationLayout}>
            <div className={previewStyles.conversationColumn}>
              <header className={cx(styles.topbar, styles.assistantTopbar)}>
                {!sidebarOpen && (
                  <button className={styles.iconButton} onClick={() => setSidebarOpen(true)} aria-label={t("sidebar.expand")} title={t("sidebar.expand")}>
                    <PanelLeftOpen size={16} />
                  </button>
                )}
                {!sidebarOpen && <UpdateIndicator busy={generatingIds.length > 0} />}
                <h1 className={styles.assistantName}>
                  <span className={styles.assistantAvatar} aria-hidden><BrandMark size={12} /></span>
                  {t("assistant.title")}
                </h1>
              </header>
              {!assistantId ? (
                <div className={styles.center}>
                  {assistantError && !assistantLoading ? (
                    <>
                      <p className={styles.loadError}>{assistantError}</p>
                      <button type="button" className={styles.textButton} onClick={() => void loadAssistant()}>
                        <RotateCcw size={13} aria-hidden />
                        {t("common.reload")}
                      </button>
                    </>
                  ) : (
                    <p className={styles.muted}>{t("chat.loadingConversation")}</p>
                  )}
                </div>
              ) : assistantThread && (assistantThread.messages.length > 0 || !assistantThread.loading) ? (
                assistantThread.error && assistantThread.messages.length === 0 ? (
                  <div className={styles.center}>
                    <p className={styles.loadError}>{errorText(assistantThread.error, t, lang)}</p>
                    <button type="button" className={styles.textButton} onClick={() => void chat.loadConversation(assistantId)}>
                      <RotateCcw size={13} aria-hidden />
                      {t("common.reload")}
                    </button>
                  </div>
                ) : (
                  <MessageList
                    conversationId={assistantId}
                    messages={assistantThread.messages}
                    bubbles
                    topSlot={(
                      <AssistantIntro
                        name={user.displayName}
                        noSpaces={chat.subjects.length === 0 && !chat.listLoading && !chat.listError}
                        fresh={assistantThread.messages.length === 0}
                        disabled={assistantPhase !== null}
                        onCreateSpace={() => setSpaceDialog({})}
                        onPick={(text) => {
                          if (starterBusy.current) return;
                          starterBusy.current = true;
                          void chat.sendTo(assistantId, text).then((ok) => {
                            if (!ok) chat.setDraftFor(assistantId, text);
                          }).finally(() => { starterBusy.current = false; });
                        }}
                      />
                    )}
                    contextSummary={assistantThread.contextSummary}
                    problems={problemsById}
                    memoriesById={memoriesById}
                    conversationSubjectId={null}
                    subjectNames={subjectNames}
                    phase={assistantPhase}
                    followNonce={chat.followNonceFor(assistantId)}
                    showNav
                    onRegenerate={() => void chat.regenerate(assistantId)}
                    onStartExercise={(problemId) => void chat.startExercise(problemId)}
                    onOpenMemories={openMemories}
                    onDecideTool={(approvalId, allow) => void chat.decideTool(approvalId, allow)}
                    onSendText={(text) => chat.sendTo(assistantId, text)}
                    onOpenCitation={openAssistantCitation}
                    onReviewSuggestion={handleReviewSuggestion}
                    onStudySuggestionsChange={chat.patchStudySuggestions}
                  />
                )
              ) : (
                <div className={styles.center}>
                  <p className={styles.muted}>{t("chat.loadingConversation")}</p>
                </div>
              )}

              {assistantId && (
                <div className={styles.dock}>
                  {modelBanner}
                  {failureBar}
                  <Composer
                    conversationId={assistantId}
                    messages={assistantThread?.messages}
                    generalChat
                    compact
                    placeholder={t("assistant.placeholder")}
                    value={chat.draftFor(assistantId)}
                    onChange={(value) => chat.setDraftFor(assistantId, value)}
                    quote={chat.quoteFor(assistantId)}
                    onQuote={(text) => chat.setQuoteFor(assistantId, text)}
                    onClearQuote={() => chat.clearQuote(assistantId)}
                    onSend={(source) => void chat.sendTo(
                      assistantId,
                      chat.draftFor(assistantId),
                      false,
                      null,
                      source === "manual" ? chat.quoteFor(assistantId) : "",
                    )}
                    onStop={() => void chat.stop(assistantId)}
                    onRevise={() => chat.reviseTo(assistantId, chat.draftFor(assistantId), null)}
                    phase={assistantPhase}
                    busy={chat.creating}
                    autoFocusKey={assistantId}
                    modelKey={chat.modelKeyFor(assistantId)}
                    onModelKeyChange={(key) => chat.setConversationModel(assistantId, key)}
                    mode={null}
                  />
                </div>
              )}
            </div>
            {assistantId && citationPreview?.conversationId === assistantId && (
              <MaterialPreviewPanel
                citation={citationPreview.request}
                initialPage={citationPreview.request.page}
                quote={citationPreview.request.excerpt}
                onClose={() => setCitationPreview(null)}
              />
            )}
          </div>
        ) : view.type === "agenda" ? (
          <AgendaPage
            subjects={chat.subjects}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpenThread={(threadId, subjectId) => {
              if (!subjectId) return showConversation(threadId);
              // 学习空间页挂载时会恢复上次打开的面板，预先写入即可直接打开这个支线
              try {
                localStorage.setItem(`knowgap.space.panel.v1:${API_BASE_URL}:${subjectId}`,
                  JSON.stringify({ mode: "thread", id: threadId }));
              } catch { /* 存储不可用时只打开空间 */ }
              openSpace(subjectId);
            }}
            onOpenSpace={(subjectId) => openSpace(subjectId)}
            onNotify={push}
          />
        ) : view.type === "learn" ? (
          <LearnHome
            displayName={user.displayName}
            subjects={chat.subjects}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpenSpace={openSpace}
          />
        ) : view.type === "spaces" ? (
          <SpacesPage
            subjects={chat.subjects}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpen={(id) => setView({ type: "subject", id })}
            onCreate={() => setSpaceDialog({})}
            onEdit={(id) => setSpaceDialog({ editId: id })}
            onDelete={chat.deleteSubject}
          />
        ) : view.type === "subject" ? (
          pageSubject ? (
            <>
            {(modelBanner || failureBar) && <div className={styles.spaceAlert}>{modelBanner}{failureBar}</div>}
            <SubjectPage
              subject={pageSubject}
              chat={chat}
              narrow={narrow}
              sidebarOpen={sidebarOpen}
              memoriesById={memoriesById}
              problemsById={problemsById}
              subjectNames={subjectNames}
              userId={user.id}
              onOpenSidebar={() => setSidebarOpen(true)}
              onPanelDocked={setPanelDocked}
              onEdit={(tab) => setSpaceDialog({ editId: pageSubject.id, tab })}
              onDelete={(materials) => deleteSpace(pageSubject.id, materials)}
            />
            </>
          ) : (
            <div className={styles.center}>
              <p className={styles.muted}>{subjectMissing ? t("chat.spaceMissing") : t("chat.spaceLoading")}</p>
            </div>
          )
        ) : chat.activeId ? (
          <div className={previewStyles.citationLayout}>
            <div className={previewStyles.conversationColumn}>
              <header className={styles.topbar}>
                {!sidebarOpen && (
                  <button className={styles.iconButton} onClick={() => setSidebarOpen(true)} aria-label={t("sidebar.expand")} title={t("sidebar.expand")}>
                    <PanelLeftOpen size={16} />
                  </button>
                )}
                {!sidebarOpen && <UpdateIndicator busy={generatingIds.length > 0} />}
                <h1 className={styles.title}>
                  {contextSubjectId && contextSubjectName && (
                    <>
                      <button className={styles.crumb} onClick={() => openSpace(contextSubjectId)} title={t("chat.openSpace")}>
                        <Folder size={13} aria-hidden />
                        {contextSubjectName}
                      </button>
                      <ChevronRight size={13} className={styles.crumbSep} aria-hidden />
                    </>
                  )}
                  <span className={styles.titleText}>{title}</span>
                </h1>
              </header>
            {thread && (thread.messages.length > 0 || !thread.loading) ? (
              thread.error && thread.messages.length === 0 ? (
                <div className={styles.center}>
                  <p className={styles.loadError}>{errorText(thread.error, t, lang)}</p>
                  <button className={styles.textButton} onClick={() => void chat.loadConversation(chat.activeId!)}>
                    <RotateCcw size={13} aria-hidden />
                    {t("common.reload")}
                  </button>
                </div>
              ) : thread.messages.length === 0 ? (
                <div className={styles.center}>
                  <p className={styles.muted}>{t("chat.emptyConversation")}</p>
                </div>
              ) : (
                <MessageList
                  conversationId={chat.activeId}
                  messages={thread.messages}
                  bubbles={chat.activeId === interviewId}
                  contextSummary={thread.contextSummary}
                  problems={problemsById}
                  memoriesById={memoriesById}
                  conversationSubjectId={chat.activeConversation?.subjectId ?? null}
                  subjectNames={subjectNames}
                  phase={phase}
                  followNonce={chat.followNonceFor(chat.activeId)}
                  showNav
                  onRegenerate={() => void chat.regenerate(chat.activeId!)}
                  onStartExercise={(problemId) => void chat.startExercise(problemId)}
                  onOpenMemories={openMemories}
                  onDecideTool={(approvalId, allow) => void chat.decideTool(approvalId, allow)}
                  onSendText={(text) => chat.sendTo(chat.activeId!, text)}
                  onOpenCitation={openCitationPreview}
                />
              )
            ) : (
              <div className={styles.center}>
                <p className={styles.muted}>{t("chat.loadingConversation")}</p>
              </div>
            )}

            <div className={styles.dock}>
              {modelBanner}
              {failureBar}
                  <Composer
                    conversationId={chat.activeId}
                    acceptUnscoped
                    messages={thread?.messages}
                    generalChat={chat.activeConversation?.kind === "chat"}
                    subjectId={contextSubjectId}
                    placeholder={chat.activeId && chat.activeId === interviewId && thread?.messages.length === 1 ? tx("说说你的情况…") : undefined}
                    value={chat.draft}
                    onChange={chat.setDraft}
                    quote={chat.quoteFor(chat.draftKey)}
                    onQuote={(text) => chat.setQuoteFor(chat.draftKey, text)}
                    onClearQuote={() => chat.clearQuote(chat.draftKey)}
                    onSend={(source) => void chat.sendMessage(undefined, source === "manual" ? chat.mode : null, source === "manual")}
                    onStop={() => chat.activeId && void chat.stop(chat.activeId)}
                    onRevise={() => chat.activeId ? chat.reviseTo(chat.activeId, chat.draft, chat.mode) : undefined}
                    phase={phase}
                    busy={chat.creating}
                    problems={chat.problems}
                    onStartExercise={(problemId) => void chat.startExercise(problemId)}
                    autoFocusKey={chat.activeId}
                    modelKey={chat.modelKeyFor(chat.activeId)}
                    onModelKeyChange={(key) => chat.setConversationModel(chat.activeId, key)}
                    mode={chat.mode}
                    onModeChange={chat.setMode}
                  />
            </div>
            </div>
            {citationPreview?.conversationId === chat.activeId && (
              <MaterialPreviewPanel
                citation={citationPreview.request}
                initialPage={citationPreview.request.page}
                quote={citationPreview.request.excerpt}
                onClose={() => setCitationPreview(null)}
              />
            )}
          </div>
        ) : (
          <div className={cx(styles.home, todayStyles.homeViewport)}>
            {!sidebarOpen && (
              <button className={cx(styles.iconButton, styles.floatingToggle)} onClick={() => setSidebarOpen(true)} aria-label={t("sidebar.expand")} title={t("sidebar.expand")}>
                <PanelLeftOpen size={16} />
              </button>
            )}
            <div className={styles.homeTopRight}>
              {!sidebarOpen && <UpdateIndicator busy={generatingIds.length > 0} />}
            </div>

            <div className={cx(styles.homeInner, todayStyles.homeContent)}>
              <div className={styles.heroHead}>
                <BrandLockup />
                <h2 className={styles.greeting}>
                  <span>{greeting(t, user.displayName)}</span>
                </h2>
              </div>

              {modelBanner}
              {failureBar}
              <Composer
                hero
                acceptUnscoped
                subjectId={contextSubjectId}
                value={chat.draft}
                onChange={chat.setDraft}
                quote={chat.quoteFor(chat.draftKey)}
                onQuote={(text) => chat.setQuoteFor(chat.draftKey, text)}
                onClearQuote={() => chat.clearQuote(chat.draftKey)}
                modelKey={chat.pendingModelKey}
                onModelKeyChange={(key) => chat.setConversationModel(null, key)}
                onSend={async (source) => {
                  const spaceId = chat.draftSubjectId;
                  const ok = await chat.sendMessage(undefined, source === "manual" ? chat.mode : null, source === "manual");
                  if (ok && spaceId) setView({ type: "subject", id: spaceId });
                }}
                onStop={() => undefined}
                phase={null}
                busy={chat.creating}
                problems={chat.problems}
                ensureConversation={chat.ensureUploadConversation}
                onFilesCleared={chat.discardDraftConversation}
                onStartExercise={async (problemId) => {
                  const spaceId = chat.draftSubjectId;
                  const ok = await chat.startExercise(problemId);
                  if (ok && spaceId) setView({ type: "subject", id: spaceId });
                }}
                autoFocusKey="new"
                placeholder={contextSubjectName ? t("chat.homePlaceholderInSpace", { name: contextSubjectName }) : t("chat.homePlaceholder")}
                mode={chat.mode}
                onModeChange={chat.setMode}
              />

              {/* 开始输入后收起下方内容，问候与输入框随之回到视口中央 */}
              <div className={cx(styles.homeBelow, composing && styles.homeBelowHidden)} inert={composing} aria-hidden={composing || undefined}>
              <div className={styles.homeBelowInner}>
              {/* 新对话归到哪个学习空间；安静的一行，不跟输入框抢注意力 */}
              <div className={styles.homeSpace}>
                <SubjectPicker
                  subjects={chat.subjects}
                  value={chat.draftSubjectId}
                  onChange={(subjectId) => chat.newChat(subjectId)}
                  onCreate={() => setSpaceDialog({})}
                />
              </div>

              <GettingStarted
                userId={user.id}
                hasSpace={chat.subjects.length > 0}
                onCreateSpace={() => setSpaceDialog({})}
                onExplain={() => {
                  const space = recentSpaces[0];
                  if (space?.mainConversationId) {
                    setView({ type: "subject", id: space.id });
                    void chat.sendTo(space.mainConversationId, tx("用一个具体例子讲清一个核心概念"));
                    return;
                  }
                  setView({ type: "chat" });
                  chat.setDraft(tx("用一个具体例子讲清一个核心概念"));
                  document.getElementById(COMPOSER_ID)?.focus();
                }}
                onQuiz={() => {
                  const space = recentSpaces[0];
                  if (space?.mainConversationId) {
                    setView({ type: "subject", id: space.id });
                    void chat.sendTo(space.mainConversationId, tx("考考我"));
                    return;
                  }
                  chat.setDraft(tx("考考我"));
                  document.getElementById(COMPOSER_ID)?.focus();
                }}
                onSchedule={() => setView({ type: "agenda" })}
                onSheet={() => {
                  const space = recentSpaces[0];
                  if (!space) {
                    setSpaceDialog({});
                    return;
                  }
                  setView({ type: "subject", id: space.id });
                  window.setTimeout(() => {
                    window.dispatchEvent(new CustomEvent(OPEN_SPACE_PANEL_EVENT, {
                      detail: { mode: "cheatsheet", subjectId: space.id },
                    }));
                  }, 60);
                }}
              />
              <TodayPanel
                conversations={chat.conversations}
                onPlanReview={() => {
                  chat.setDraft(tx("让 AI 帮我排这周的复习"));
                  document.getElementById(COMPOSER_ID)?.focus();
                }}
                onOpenConversation={showConversation}
              />
              </div>
              </div>
            </div>
          </div>
        )}
        </div>
        </ComposerCovered.Provider>
        {openedPage && !appBlocked && (
          <PageReader
            key={openedPage.id}
            id={openedPage.id}
            chat={chat}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onClose={closePage}
            onNotify={push}
            onOpenModels={() => openSettings("models")}
            onOpenConversation={showPageConversation}
          />
        )}
      </main>

      {memoryExit.value && (
        <>
          {narrow && memoryOpen && <button className={cx(styles.backdrop, styles.backdropOpen)} aria-label={t("chat.closeMemories")} onClick={() => setMemoryOpen(false)} />}
          <aside ref={memoryPanelRef} className={styles.drawer} data-leaving={memoryExit.leaving ? "right" : undefined} inert={memoryExit.leaving}>
            <MemoryDrawer
              memories={chat.memories}
              subjects={chat.subjects}
              contextSubjectId={contextSubjectId}
              loading={chat.memoriesLoading}
              error={chat.memoriesError}
              focusIds={memoryFocus}
              conversationTitles={conversationTitles}
              onClose={() => setMemoryOpen(false)}
              onRefresh={() => void chat.loadMemories()}
              onUpdate={chat.updateMemory}
              onDelete={chat.deleteMemory}
              onOpenConversation={(id) => { showConversation(id); if (narrow) setMemoryOpen(false); }}
              onStartOnboarding={() => {
                setMemoryOpen(false);
                openSettings("profile", "preferences");
              }}
              onOpenNotes={() => {
                setMemoryOpen(false);
                openSettings("profile", "about");
              }}
              onPractice={() => {
                setMemoryOpen(false);
                const space = recentSpaces[0];
                if (space?.mainConversationId) {
                  setView({ type: "subject", id: space.id });
                  void chat.sendTo(space.mainConversationId, tx("用一个具体例子讲清一个核心概念"));
                  return;
                }
                if (view.type === "assistant") {
                  // 助理不讲课，换到新对话里
                  setView({ type: "chat" });
                  chat.newChat();
                  chat.setDraftFor("new", tx("用一个具体例子讲清一个核心概念"));
                  return;
                }
                chat.setDraft(tx("用一个具体例子讲清一个核心概念"));
                document.getElementById(COMPOSER_ID)?.focus();
              }}
            />
          </aside>
        </>
      )}

      <Leave>{helpOpen && (
        <HelpCenter
          desktop={Boolean(window.knowgap)}
          userId={user.id}
          onClose={() => setHelpOpen(false)}
          onTry={(action: HelpAction) => {
            setHelpOpen(false);
            const space = recentSpaces[0];
            const openMain = (text: string) => {
              if (space?.mainConversationId) {
                setView({ type: "subject", id: space.id });
                chat.setDraftFor(space.mainConversationId, text);
                return;
              }
              setView({ type: "chat" });
              if (view.type === "assistant") {
                chat.newChat();
                chat.setDraftFor("new", text);
              } else chat.setDraft(text);
              window.setTimeout(() => document.getElementById(COMPOSER_ID)?.focus(), 0);
            };
            if (action === "explain") openMain(tx("用一个具体例子讲清一个核心概念"));
            else if (action === "quiz" || action === "select") openMain(action === "quiz" ? tx("考考我") : tx("选中我回复里的一句话，再追问"));
            else if (action === "plan") openMain(tx("先列一个学习计划，再讲第一个概念"));
            else if (action === "agenda" || action === "schedule") setView({ type: "agenda" });
            else if (action === "graph" || action === "sheet") {
              if (!space) { setView({ type: "spaces" }); return; }
              setView({ type: "subject", id: space.id });
              window.setTimeout(() => {
                window.dispatchEvent(new CustomEvent(OPEN_SPACE_PANEL_EVENT, {
                  detail: { mode: action === "graph" ? "graph" : "cheatsheet", subjectId: space.id },
                }));
              }, 60);
            } else if (action === "spotlight") {
              push({ tone: "info", title: quickShortcut
                ? tx("{shortcut} 随时快问", { shortcut: quickShortcut }) : tx("从托盘打开快问") });
            }
          }}
        />
      )}</Leave>

      {settingsExit.value && (
        <SettingsDialog
          leaving={settingsExit.leaving}
          source={DATA_SOURCE}
          health={health}
          studentId={user.id}
          user={user}
          initialTab={settingsTab}
          initialGroup={settingsGroup}
          modelSignal={modelSignal}
          modelError={modelError}
          onCheckHealth={() => void checkHealth()}
          onConfigChange={handleConfigChange}
          onTestModel={testModel}
          onRename={onRename}
          onUploadAvatar={onUploadAvatar}
          onRemoveAvatar={onRemoveAvatar}
          onRestartOnboarding={() => startOnboardingChat(true)}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {spaceSettings && (
        <SpaceSettingsDialog
          leaving={spaceSettingsExit.leaving}
          key={spaceSettings.id}
          subject={spaceSettings}
          initialTab={spaceSettingsExit.value?.tab}
          memories={chat.memories}
          subjects={chat.subjects}
          conversationTitles={conversationTitles}
          onClose={() => setSpaceDialog(null)}
          onUpdate={(id, input) => chat.updateSubject(id, input)}
          mainModelKey={spaceSettings.mainConversationId
            ? chat.modelKeyFor(spaceSettings.mainConversationId, spaceSettings.mainModelKey)
            : null}
          onMainModelChange={async (key) => (spaceSettings.mainConversationId
            ? chat.setConversationModel(spaceSettings.mainConversationId, key)
            : false)}
          onDelete={(materials) => deleteSpace(spaceSettings.id, materials)}
          onUpdateMemory={chat.updateMemory}
          onDeleteMemory={chat.deleteMemory}
          onOpenConversation={(id) => {
            setSpaceDialog(null);
            // 本空间的主线或支线：留在学习空间页里打开；别处的对话（比如记忆证据来自普通对话）照常打开
            const found = chat.conversations.find((item) => item.id === id);
            if (found && found.subjectId !== spaceSettings.id) return showConversation(id);
            rememberSpacePanel(spaceSettings.id, id === spaceSettings.mainConversationId ? null : id);
            setView({ type: "subject", id: spaceSettings.id });
          }}
        />
      )}
      {scheduleExit.value && (
        <ScheduleDialog
          leaving={scheduleExit.leaving}
          item={scheduleExit.value.item}
          initial={scheduleExit.value.initial}
          onClose={() => setScheduleDialog(null)}
          onSave={async (fields) => {
            const id = scheduleExit.value?.item?.id;
            await (id ? schedulesApi.update(id, fields) : schedulesApi.create(fields));
            void refreshSchedules();
          }}
          onDelete={scheduleExit.value.item ? async () => {
            await schedulesApi.remove(scheduleExit.value!.item!.id);
            void refreshSchedules();
          } : null}
          onOpenStartup={window.knowgap ? () => { setScheduleDialog(null); openSettings("general"); } : undefined}
        />
      )}
      {createSpaceExit.value && (
        <CreateSpaceDialog
          leaving={createSpaceExit.leaving}
          onClose={() => setSpaceDialog(null)}
          onCreate={async (input: SpaceInput & { name: string }, files: File[]) => {
            const subject = await chat.createSubject(input);
            if (!subject) return false;
            if (files.length) {
              // 不等解析：空间先建好，资料在后台传，新空间打开时右侧直接显示资料库和进度
              uploadQueue.enqueue(files, subject.id);
              try {
                localStorage.setItem(`knowgap.space.panel.v1:${API_BASE_URL}:${subject.id}`, JSON.stringify({ mode: "info", section: "files" }));
              } catch { /* 记不住面板也不影响上传 */ }
            }
            requestOutline(subject);
            setView({ type: "subject", id: subject.id });
            return true;
          }}
        />
      )}
      <Toaster toasts={toasts} onDismiss={dismiss} />
      {!appBlocked && <TaskComposer subjects={chat.subjects} />}
    </div>
    </SpaceOutlineMaterialCount.Provider>
  );
}

export function ChatApp() {
  const auth = useAuth();
  if (DATA_SOURCE === "api" && auth.status !== "ready") {
    return <StartupStatus error={auth.status === "error" ? auth.error : ""} onRetry={() => void auth.retry()} />;
  }
  if (!auth.user) return null;
  return (
    <AuthenticatedChat
      key={auth.user.id}
      user={auth.user}
      onRename={auth.rename}
      onUploadAvatar={auth.uploadAvatar}
      onRemoveAvatar={auth.removeAvatar}
    />
  );
}
