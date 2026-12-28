"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import {
  BookOpen, ChevronDown, FileCode2, FileSpreadsheet, FileText, FileType, Folder, FolderPlus, LayoutGrid,
  List, MoreHorizontal, PanelLeftOpen, Plus, Presentation, Search, Sheet, Trash2, Upload, X,
} from "lucide-react";
import { MaterialPreviewPanel } from "./MaterialPreviewPanel";
import { MaterialMoveDialog } from "./MaterialMoveDialog";
import { MaterialCover } from "@/components/materials/MaterialCover";
import { FolderActions } from "@/components/materials/FolderActions";
import { FolderBreadcrumb, MATERIAL_DRAG_TYPE } from "@/components/materials/FolderBreadcrumb";
import { FolderDeleteDialog } from "@/components/materials/FolderDeleteDialog";
import { FolderNameInput } from "@/components/materials/FolderNameInput";
import { useMaterialFolders } from "@/components/materials/useMaterialFolders";
import folderStyles from "@/components/materials/folders.module.css";
import { useI18n } from "@/components/LanguageProvider";
import { createMaterialClient } from "@/lib/api/material-client";
import { usePollWhile } from "@/lib/materials/recognition";
import { toApiError } from "@/lib/api/errors";
import { DOCUMENT_EXTENSIONS, MAX_UPLOAD_BYTES } from "@/lib/chat/attachments";
import type { Subject } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { errorText } from "@/lib/i18n/errors";
import { formatRelativeTime } from "@/lib/labels";
import { fileExtension, KIND_LABELS, kindFromFilename, type MaterialKind } from "@/lib/materials/kinds";
import type { CourseMaterial, MaterialFolder, SourceReference } from "@/lib/types";
import { sourceLocation } from "./SourceReferences";
import styles from "./MaterialLibrary.module.css";
import { Leave } from "@/components/ui/Leave";

type ViewMode = "grid" | "list";
type KindFilter = "all" | MaterialKind;
type ScopeFilter = "all" | "general" | string;

// Office 格式复用聊天附件卡片（FileCard.tsx / GeneratedFiles.tsx）同一套图标，保持全站一致。
const OFFICE_ICON = { docx: FileType, pptx: Presentation, xlsx: FileSpreadsheet } as const;

/** 参照截图 2/3/4 绘制的彩色文件类型图标（小号用于列表/卡片头，大号用于网格卡片中央） */
function FileKindIcon({ kind, size = "sm" }: { kind: MaterialKind; size?: "sm" | "lg" }) {
  if (size === "lg") {
    if (kind === "pdf") {
      return (
        <svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden className={styles.iconPdf}>
          <path
            d="M11 6h12l8 8v18a2 2 0 0 1-2 2H11a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path d="M23 6v8h8" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          <text x="20" y="27" textAnchor="middle" fill="currentColor" fontSize="8.5" fontWeight="700" fontFamily="sans-serif">
            PDF
          </text>
        </svg>
      );
    }
    if (kind === "md") {
      return (
        <svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden className={styles.iconMd}>
          <rect x="8" y="7" width="24" height="26" rx="4" stroke="currentColor" strokeWidth="1.8" />
          <path d="M13 15h14M13 20h14M13 25h9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    }
    if (kind === "docx" || kind === "pptx" || kind === "xlsx") {
      const Icon = OFFICE_ICON[kind];
      return <Icon size={40} strokeWidth={1.4} aria-hidden className={styles.iconOffice} />;
    }
    if (kind === "csv") {
      return <Sheet size={40} strokeWidth={1.4} aria-hidden className={styles.iconTxt} />;
    }
    return (
      <svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden className={styles.iconTxt}>
        <path
          d="M11 6h12l8 8v18a2 2 0 0 1-2 2H11a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path d="M23 6v8h8M14 19h12M14 24h8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  if (kind === "pdf") {
    return <span className={cx(styles.miniBadge, styles.miniPdf)}>PDF</span>;
  }
  if (kind === "md") {
    return (
      <span className={cx(styles.miniIconWrap, styles.iconMd)}>
        <FileCode2 size={15} aria-hidden />
      </span>
    );
  }
  if (kind === "docx" || kind === "pptx" || kind === "xlsx") {
    const Icon = OFFICE_ICON[kind];
    return (
      <span className={cx(styles.miniIconWrap, styles.iconOffice)}>
        <Icon size={15} aria-hidden />
      </span>
    );
  }
  if (kind === "csv") {
    return (
      <span className={cx(styles.miniIconWrap, styles.iconTxt)}>
        <Sheet size={15} aria-hidden />
      </span>
    );
  }
  return (
    <span className={cx(styles.miniIconWrap, styles.iconTxt)}>
      <FileText size={15} aria-hidden />
    </span>
  );
}

export function MaterialLibrary({
  enabled,
  onBack,
  onChange,
  unassigned = false,
  subjects = [],
  sidebarOpen = true,
  onOpenSidebar,
  tabs,
}: {
  enabled: boolean;
  onBack?: () => void;
  onChange?: () => void;
  unassigned?: boolean;
  subjects?: Subject[];
  sidebarOpen?: boolean;
  onOpenSidebar?: () => void;
  /** 标题旁的“文件 / 页面”切换 */
  tabs?: ReactNode;
}) {
  const { lang, t, tx } = useI18n();
  const client = useMemo(() => createMaterialClient(), []);
  const [documents, setDocuments] = useState<CourseMaterial[]>([]);
  const [results, setResults] = useState<SourceReference[]>([]);
  const [query, setQuery] = useState("");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false);
  const [uploadTargetSubjectId, setUploadTargetSubjectId] = useState<string | undefined>(undefined);
  const [menuDocId, setMenuDocId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [loading, setLoading] = useState(false);
  const [operation, setOperation] = useState<"upload" | "search" | "delete" | "move" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [previewDoc, setPreviewDoc] = useState<CourseMaterial | null>(null);
  const [movingDoc, setMovingDoc] = useState<CourseMaterial | null>(null);
  const [creating, setCreating] = useState(false);
  const [batchMoving, setBatchMoving] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null | undefined>(undefined);

  const fileInput = useRef<HTMLInputElement>(null);
  const uploadMenuRef = useRef<HTMLDivElement>(null);
  const docMenuRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const pending = useRef(false);

  const subjectMap = useMemo(
    () => Object.fromEntries(subjects.map((s) => [s.id, s])),
    [subjects],
  );

  // 读取全部资料（支持在前端按通用/空间/文件类型秒级切换筛选）
  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setDocuments(await client.list({}));
    } catch (failure) {
      setError(errorText(toApiError(failure), t, lang));
    } finally {
      setLoading(false);
    }
  }, [client, lang, t]);

  usePollWhile(enabled && documents.some((doc) => doc.recognizing), async () => setDocuments(await client.list({})));

  // 「全部」不显示文件夹；通用资料库与单个空间各有一棵树
  const scopeKey: string | null | undefined = scopeFilter === "all"
    ? undefined
    : scopeFilter === "general" ? null : scopeFilter;
  const folders = useMaterialFolders(client, scopeKey, {
    onChanged: async () => {
      await refresh();
      onChange?.();
    },
    onError: (failure) => setError(errorText(toApiError(failure), t, lang)),
  });

  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, refresh]);

  // 切换「全部」/通用/空间时，不能把上一范围的新建输入框带到新范围。
  useEffect(() => {
    setCreating(false);
  }, [scopeKey]);

  useEffect(() => () => {
    generation.current += 1;
  }, []);

  useEffect(() => {
    if (!uploadMenuOpen && !menuDocId) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      const element = event.target instanceof Element ? event.target : null;
      if (uploadMenuOpen && !uploadMenuRef.current?.contains(target)) setUploadMenuOpen(false);
      // 点卡片右上角的「…」时不要把刚打开的菜单又收起来；点菜单外部才收起。
      if (menuDocId && !docMenuRef.current?.contains(target) && !element?.closest("[data-doc-menu-trigger]")) {
        setMenuDocId(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setUploadMenuOpen(false);
        setMenuDocId(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [uploadMenuOpen, menuDocId]);

  async function upload(file: File, targetSubjectId?: string, folderId?: string | null) {
    if (pending.current) return;
    setError(null);
    setNotice(null);
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(tx("单份资料不能超过 100 MB。"));
      return;
    }
    // 后缀决定归档类型：.doc/.ppt/.xls 归到对应的新版 Office 类型，和后端 LEGACY_KINDS 一致。
    const kind = kindFromFilename(file.name);
    if (!kind) {
      setError(tx("请上传 PDF、Word（.docx / .doc）、PowerPoint（.pptx / .ppt）、Excel（.xlsx / .xls）、TXT、Markdown、CSV 或代码文件。"));
      return;
    }
    const targetScope = targetSubjectId ?? null;
    const effectiveFolder = folderId !== undefined
      ? folderId
      : targetScope === (scopeKey ?? null) ? folders.currentId : null;
    pending.current = true;
    setOperation("upload");
    try {
      const created = await client.upload(file, targetSubjectId, undefined, effectiveFolder);
      // 后端按内容识别类型；类型缺失或不被认识时用后缀兜底，保证卡片、筛选和预览一致。
      const material: CourseMaterial = created.kind === kind ? created : { ...created, kind };
      setDocuments((current) => [material, ...current.filter((item) => item.id !== material.id)]);
      onChange?.();
      // 自动归档：切到新资料按后缀归档的类型；如果当前在别的空间/归属里，也切到它的归属，
      // 保证上传后立刻能看到这份资料。
      setKindFilter(kind);
      setScopeFilter((current) => {
        const target = targetSubjectId ?? "general";
        return current === "all" || current === target ? current : target;
      });
      setQuery("");
      setResults([]);
      setSearched(false);
      const scopeName = targetSubjectId && subjectMap[targetSubjectId]
        ? `「${subjectMap[targetSubjectId].name}」`
        : tx("通用资料库");
      setNotice(tx("已添加 {name} 至{scope}，并按 {extension} 归档到「{type}」。", {
        name: material.title,
        scope: scopeName,
        extension: `.${fileExtension(file.name)}`,
        type: tx(KIND_LABELS[kind]),
      }));
    } catch (failure) {
      setError(errorText(toApiError(failure), t, lang));
    } finally {
      pending.current = false;
      setOperation(null);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function searchContent(event?: FormEvent, customQuery?: string) {
    event?.preventDefault();
    const q = (customQuery ?? query).trim();
    if (!q || pending.current) return;
    const version = ++generation.current;
    pending.current = true;
    setOperation("search");
    setError(null);
    setSearched(false);
    setResults([]);
    try {
      const data = await client.search(q);
      if (version === generation.current) {
        setResults(data);
        setSearched(true);
      }
    } catch (failure) {
      if (version === generation.current) setError(errorText(toApiError(failure), t, lang));
    } finally {
      pending.current = false;
      setOperation(null);
    }
  }

  async function remove(document: CourseMaterial) {
    if (pending.current) return;
    pending.current = true;
    setOperation("delete");
    setError(null);
    setNotice(null);
    try {
      await client.remove(document.id);
      setDocuments((current) => current.filter((item) => item.id !== document.id));
      onChange?.();
      setResults((current) => current.filter((source) => source.documentId !== document.id));
      setPreviewDoc((current) => (current?.id === document.id ? null : current));
      setNotice(tx("已删除 {name}。", { name: document.title }));
      setConfirmId(null);
      setMenuDocId(null);
    } catch (failure) {
      setError(errorText(toApiError(failure), t, lang));
    } finally {
      pending.current = false;
      setOperation(null);
    }
  }

  async function moveDocument(document: CourseMaterial, subjectId: string | null, folderId?: string | null) {
    pending.current = true;
    setOperation("move");
    setError(null);
    setNotice(null);
    try {
      const moved = await client.move(document.id, subjectId, folderId ?? null);
      setDocuments((current) => current.map((item) => item.id === moved.id ? moved : item));
      setPreviewDoc((current) => current?.id === moved.id ? moved : current);
      onChange?.();
    } finally {
      pending.current = false;
      setOperation(null);
    }
  }

  const moveAction = (doc: CourseMaterial) => (doc.subjectId !== null || subjects.length > 0 || folders.folders.length > 0) && (
    <button type="button" role="menuitem" disabled={Boolean(operation)} onClick={() => {
      setMenuDocId(null);
      setConfirmId(null);
      setMovingDoc(doc);
    }}>
      {t("materials.move")}
    </button>
  );

  const triggerUpload = (subjectId?: string) => {
    setUploadTargetSubjectId(subjectId);
    setUploadMenuOpen(false);
    fileInput.current?.click();
  };

  const keyword = query.trim().toLowerCase();
  const filteredDocs = useMemo(() => {
    return documents.filter((doc) => {
      if (kindFilter !== "all" && doc.kind !== kindFilter) return false;
      if (scopeFilter === "general" && doc.subjectId !== null) return false;
      if (scopeFilter !== "all" && scopeFilter !== "general" && doc.subjectId !== scopeFilter) return false;
      if (scopeKey !== undefined && (doc.folderId ?? null) !== folders.currentId) return false;
      if (keyword && !doc.title.toLowerCase().includes(keyword)) return false;
      return true;
    });
  }, [documents, kindFilter, scopeFilter, keyword, scopeKey, folders.currentId]);

  // 归属和类型是两件事，分成两组，可以叠加
  const scopeOptions: Array<{ id: ScopeFilter; label: string; color?: string }> = [
    { id: "all", label: tx("全部") },
    { id: "general", label: tx("通用资料") },
    ...subjects.map((sub) => ({ id: sub.id, label: sub.name, color: sub.color })),
  ];
  // 只列这个范围里真有的类型；只有一种时不用筛
  const kindsHere = (Object.keys(KIND_LABELS) as MaterialKind[]).filter((kind) => kind === kindFilter || documents.some((doc) => doc.kind === kind
    && (scopeFilter === "all" || (scopeFilter === "general" ? doc.subjectId === null : doc.subjectId === scopeFilter))));

  const selectedTotal = folders.selectedFolders.size + folders.selectedMaterials.size;

  const startDrag = (event: DragEvent, kind: "material" | "folder", id: string) => {
    event.dataTransfer.setData(MATERIAL_DRAG_TYPE, JSON.stringify({ kind, id }));
    event.dataTransfer.effectAllowed = "move";
  };

  const dropItem = (targetId: string | null, event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(undefined);
    try {
      const payload = JSON.parse(event.dataTransfer.getData(MATERIAL_DRAG_TYPE)) as { kind?: string; id?: string };
      if (!payload || typeof payload.id !== "string") return;
      if (payload.kind === "folder") {
        if (targetId !== null && folders.descendants(payload.id).has(targetId)) return;
        void folders.moveFolder(payload.id, targetId);
      } else if (payload.kind === "material") {
        void folders.moveMaterial(payload.id, targetId);
      }
    } catch {
      return;
    }
  };

  const dropProps = (targetId: string | null) => ({
    onDragOver: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes(MATERIAL_DRAG_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      setDropTarget(targetId);
    },
    onDragLeave: () => setDropTarget((current) => (current === targetId ? undefined : current)),
    onDrop: (event: DragEvent) => dropItem(targetId, event),
  });

  const folderMenu = (folder: MaterialFolder) => (
    <FolderActions
      name={folder.name}
      onRename={() => folders.setRenamingId(folder.id)}
      onMove={() => folders.setMovingFolder(folder)}
      onDelete={() => folders.setDeletingFolder(folder)}
    />
  );

  void unassigned;
  void onBack;

  return (
    <section
      className={cx(styles.page, dragOver && styles.pageDragOver, previewDoc && styles.pageSplit)}
      aria-labelledby="materials-title"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const file = e.dataTransfer.files?.[0];
        if (file) {
          const targetSubject = scopeFilter !== "all" && scopeFilter !== "general" ? scopeFilter : undefined;
          void upload(file, targetSubject, scopeKey !== undefined ? folders.currentId : null);
        }
      }}
    >
      {!sidebarOpen && onOpenSidebar && (
        <button className={styles.floatingToggle} onClick={onOpenSidebar} aria-label={tx("展开侧栏")} title={tx("展开侧栏")}>
          <PanelLeftOpen size={16} />
        </button>
      )}

      <input
        ref={fileInput}
        type="file"
        accept={DOCUMENT_EXTENSIONS.join(",")}
        className={styles.fileInput}
        aria-label={t("materials.chooseFile")}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void upload(file, uploadTargetSubjectId);
        }}
      />

      <div className={styles.layoutRow}>
      <div className={styles.container}>
        {/* 顶栏：左标题「资料库」，右网格/列表切换 + 搜索框 + 新建/上传按钮 */}
        <header className={styles.header}>
          <div className={styles.titleGroup}>
            <h1 id="materials-title" className={styles.title}>{t("materials.libraryTitle")}</h1>
            {tabs}
          </div>

          <div className={styles.toolbar}>
            {/* 网格 / 列表视图切换器（参照图 2/3/4） */}
            <div className={styles.viewSwitch} role="radiogroup" aria-label={tx("视图模式")}>
              <button
                type="button"
                role="radio"
                aria-checked={viewMode === "grid"}
                className={cx(styles.viewBtn, viewMode === "grid" && styles.viewBtnActive)}
                onClick={() => setViewMode("grid")}
                aria-label={tx("网格视图")}
                title={tx("网格视图")}
              >
                <LayoutGrid size={14} />
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={viewMode === "list"}
                className={cx(styles.viewBtn, viewMode === "list" && styles.viewBtnActive)}
                onClick={() => setViewMode("list")}
                aria-label={tx("列表视图")}
                title={tx("列表视图")}
              >
                <List size={14} />
              </button>
            </div>

            {/* 搜索框（支持筛选文件名 + 按 Enter 检索全文片段） */}
            <form className={styles.searchBox} onSubmit={(e) => void searchContent(e)} role="search">
              <Search size={13} aria-hidden />
              <input
                aria-label={t("materials.searchLibrary")}
                placeholder={t("materials.searchLibraryPlaceholder")}
                value={query}
                maxLength={600}
                onChange={(event) => {
                  generation.current += 1;
                  setQuery(event.target.value);
                  setSearched(false);
                  setResults([]);
                }}
              />
              {query && (
                <button
                  type="button"
                  className={styles.clearSearchBtn}
                  onClick={() => {
                    setQuery("");
                    setSearched(false);
                    setResults([]);
                  }}
                  aria-label={t("materials.clearSearch")}
                >
                  <X size={12} />
                </button>
              )}
            </form>

            {/* 上传 / 新建按钮（参照图 2/3/4 右上角实心胶囊按钮 `新建 ∨`） */}
            <div className={styles.menuAnchor} ref={uploadMenuRef}>
              <button
                type="button"
                className={styles.uploadPillBtn}
                disabled={Boolean(operation) || loading}
                onClick={() => {
                  if (subjects.length > 0) {
                    setUploadMenuOpen((v) => !v);
                  } else {
                    triggerUpload(undefined);
                  }
                }}
              >
                <span>{operation === "upload" ? t("materials.parsingShort") : t("materials.uploadShort")}</span>
                {subjects.length > 0 ? <ChevronDown size={13} aria-hidden /> : <Plus size={13} aria-hidden />}
              </button>

              {uploadMenuOpen && (
                <div className={styles.uploadPopover} role="menu" aria-label={tx("上传到哪里")}>
                  <p className={styles.popoverGroupTitle}>{tx("上传到")}</p>
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.popoverItem}
                    onClick={() => triggerUpload(undefined)}
                  >
                    <Upload size={13} aria-hidden />
                    <span>{tx("通用资料（所有对话可检索）")}</span>
                  </button>
                  {subjects.map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      role="menuitem"
                      className={styles.popoverItem}
                      onClick={() => triggerUpload(sub.id)}
                    >
                      <Folder size={13} style={{ color: sub.color }} aria-hidden />
                      <span className={styles.popoverSubName}>{sub.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </header>

        <div className={styles.filters}>
          <div className={styles.categoryRow} role="group" aria-label={tx("按学习空间筛选")}>
            {scopeOptions.map((option) => (
              <button key={option.id} type="button" aria-pressed={scopeFilter === option.id}
                className={cx(styles.categoryPill, scopeFilter === option.id && styles.categoryPillActive)}
                onClick={() => setScopeFilter(option.id)}>
                {option.color && <span className={styles.scopeDot} style={{ background: option.color }} aria-hidden />}
                {option.label}
              </button>
            ))}
          </div>
          {(kindsHere.length > 1 || kindFilter !== "all") && (
            <div className={cx(styles.categoryRow, styles.kindRow)} role="group" aria-label={tx("按文件类型筛选")}>
              {(["all", ...kindsHere] as KindFilter[]).map((kind) => (
                <button key={kind} type="button" aria-pressed={kindFilter === kind}
                  className={cx(styles.categoryPill, kindFilter === kind && styles.categoryPillActive)}
                  onClick={() => setKindFilter(kind)}>
                  {kind === "all" ? tx("全部类型") : tx(KIND_LABELS[kind])}
                </button>
              ))}
            </div>
          )}
        </div>

        {scopeKey !== undefined && (
          <>
            <div className={styles.folderBar}>
              <FolderBreadcrumb path={folders.path} onNavigate={folders.setCurrentId} onDropItem={dropItem} />
              <button type="button" className={styles.folderAddBtn} onClick={() => setCreating(true)}>
                <FolderPlus size={13} aria-hidden />
                <span>{t("materials.newFolder")}</span>
              </button>
            </div>
            {selectedTotal > 0 && (
              <div className={folderStyles.batchBar}>
                <span>{t("materials.selectedCount", { count: selectedTotal })}</span>
                <button type="button" onClick={() => setBatchMoving(true)}>{t("materials.batchMove")}</button>
                <button type="button" className={folderStyles.dangerButton} disabled={folders.selectedFolders.size > 0}
                  onClick={() => void folders.deleteMaterials([...folders.selectedMaterials])}>
                  {t("materials.batchDelete")}
                </button>
              </div>
            )}
          </>
        )}

        {error && (
          <div className={styles.errorBanner} role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => { setError(null); void refresh(); }}>
              {t("common.retry")}
            </button>
          </div>
        )}
        {notice && (
          <p className={styles.noticeBanner} role="status">
            {notice}
          </p>
        )}

        {/* 当输入了搜索词时，可一键检索资料内部原文片段 */}
        {query.trim() && !searched && operation !== "search" && (
          <div className={styles.deepSearchPrompt}>
            <span>{t("materials.fullTextPrompt", { query: query.trim() })}</span>
            <button type="button" onClick={() => void searchContent()}>
              {t("materials.fullTextAction")}
            </button>
          </div>
        )}

        {operation === "search" && <p className={styles.statusText}>{t("materials.searchingStatus")}</p>}
        {searched && results.length === 0 && (
          <p className={styles.statusText}>{t("materials.noTextMatch", { query: query.trim() })}</p>
        )}
        {results.length > 0 && (
          <section className={styles.resultsSection} aria-label={t("materials.resultsAria")}>
            <div className={styles.resultsHead}>
              <h3>{t("materials.matches", { count: results.length })}</h3>
              <button type="button" onClick={() => { setResults([]); setSearched(false); }}>
                {t("materials.collapseResults")}              </button>
            </div>
            <div className={styles.resultsList}>
              {results.map((source) => (
                <article className={styles.resultCard} key={source.id}>
                  <div className={styles.resultMeta}>
                    <strong>{source.title}</strong>
                    <span>{sourceLocation(source, lang)}</span>
                  </div>
                  <blockquote>{source.excerpt}</blockquote>
                </article>
              ))}
            </div>
          </section>
        )}

        {/* 主体区域：空状态 vs 网格卡片视图（图 3/4） vs 列表视图（图 2） */}
        {!enabled ? (
          <div className={styles.emptyCard}>
            <BookOpen size={22} aria-hidden />
            <h2>{t("materials.backendNeededTitle")}</h2>
            <p>{t("materials.backendNeededBody")}</p>
          </div>
        ) : loading && documents.length === 0 ? (
          <p className={styles.statusText}>{t("materials.loadingLibrary")}</p>
        ) : documents.length === 0 && folders.folders.length === 0 && !creating ? (
          <div className={styles.emptyCard}>
            <BookOpen size={22} aria-hidden />
            <h2>{t("materials.emptyTitle")}</h2>
            <p>
              {t("materials.emptyBody")}
            </p>
            <button type="button" className={styles.uploadPillBtn} onClick={() => triggerUpload(undefined)}>
              <Plus size={14} aria-hidden />
              <span>{t("materials.uploadFirst")}</span>
            </button>
          </div>
        ) : filteredDocs.length === 0 && folders.children().length === 0 && !creating ? (
          <p className={styles.statusText}>
            {scopeKey !== undefined && folders.currentId !== null ? t("materials.emptyFolder") : t("materials.noFilterMatches")}
          </p>
        ) : viewMode === "grid" ? (
          /* 网格卡片视图（严格对齐图 3 & 图 4） */
          <div className={styles.cardGrid}>
            {scopeKey !== undefined && creating && (
              <div className={cx(styles.gridCard, styles.folderCard)}>
                <div className={styles.gridCardTop}>
                  <Folder size={15} className={styles.iconOffice} aria-hidden />
                </div>
                <div className={styles.folderCreate}>
                  <FolderNameInput ariaLabel={t("materials.newFolder")} onSubmit={async (name) => {
                    if (await folders.createFolder(name)) setCreating(false);
                  }} onCancel={() => setCreating(false)} />
                </div>
              </div>
            )}
            {scopeKey !== undefined && folders.children().map((folder) => (
              <article key={folder.id} data-keep-panel className={cx(styles.gridCard, styles.folderCard, dropTarget === folder.id && styles.dropTarget)}
                draggable onDragStart={(event) => startDrag(event, "folder", folder.id)} {...dropProps(folder.id)}>
                <div className={styles.gridCardTop}>
                  <input type="checkbox" className={folderStyles.check}
                    aria-label={t("materials.selectItem", { name: folder.name })}
                    checked={folders.selectedFolders.has(folder.id)} onChange={() => folders.toggleFolder(folder.id)} />
                  {folders.renamingId === folder.id ? (
                    <FolderNameInput initial={folder.name} ariaLabel={t("materials.renameFolder")}
                      onSubmit={(name) => void folders.renameFolder(folder.id, name)}
                      onCancel={() => folders.setRenamingId(null)} />
                  ) : (
                    <span className={styles.gridCardTitle} title={folder.name}>{folder.name}</span>
                  )}
                  {folderMenu(folder)}
                </div>
                <div className={styles.gridCardCenter} onClick={() => folders.setCurrentId(folder.id)} title={folder.name}>
                  <Folder size={40} strokeWidth={1.4} className={styles.iconOffice} aria-hidden />
                </div>
                <div className={styles.gridCardFoot}>
                  <span className={styles.scopeBadge}>{tx("文件夹")}</span>
                </div>
              </article>
            ))}
            {filteredDocs.map((doc) => {
              const space = doc.subjectId ? subjectMap[doc.subjectId] : null;
              return (
                <article
                  key={doc.id} data-keep-panel
                  className={cx(styles.gridCard, menuDocId === doc.id && styles.cardMenuOpen)}
                  draggable={scopeKey !== undefined}
                  onDragStart={(event) => startDrag(event, "material", doc.id)}
                >
                  <div className={styles.gridCardTop}>
                    {scopeKey !== undefined && (
                      <input type="checkbox" className={folderStyles.check}
                        aria-label={t("materials.selectItem", { name: doc.title })}
                        checked={folders.selectedMaterials.has(doc.id)} onChange={() => folders.toggleMaterial(doc.id)} />
                    )}
                    <FileKindIcon kind={doc.kind} size="sm" />
                    <span className={styles.gridCardTitle} title={doc.title}>
                      {doc.title}
                    </span>
                    <button
                      type="button"
                      className={styles.cardMoreBtn}
                      aria-label={t("materials.moreActions", { title: doc.title })}
                      data-doc-menu-trigger
                      onClick={() => setMenuDocId(menuDocId === doc.id ? null : doc.id)}
                    >
                      <MoreHorizontal size={14} />
                    </button>
                  </div>

                  <div
                    className={styles.gridCardCenter}
                    onClick={() => {
                      setMenuDocId(null);
                      setPreviewDoc(doc);
                    }}
                    title={t("materials.preview")}
                  >
                    <MaterialCover key={doc.sizeBytes} id={doc.id} version={doc.sizeBytes} client={client} fallback={<FileKindIcon kind={doc.kind} size="lg" />} />
                  </div>

                  <div className={styles.gridCardFoot}>
                    <span className={styles.scopeBadge}>
                      {space ? space.name : t("materials.general")}
                    </span>
                    <span>
                      {doc.recognizing ? tx("图片识别中")
                        : doc.pageCount > 0 ? t("materials.pageCount", { count: doc.pageCount }) : t("materials.chunks", { count: doc.chunkCount })}
                    </span>
                  </div>

                  {menuDocId === doc.id && (
                    <div ref={docMenuRef} className={styles.docMenu} role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const baseTitle = doc.title.replace(/\.(pdf|md|txt)$/i, "");
                          setMenuDocId(null);
                          setQuery(baseTitle);
                          void searchContent(undefined, baseTitle);
                        }}
                      >
                        {t("materials.searchSnippets")}
                      </button>
                      {moveAction(doc)}
                      {confirmId === doc.id ? (
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.dangerItem}
                          disabled={Boolean(operation)}
                          onClick={() => void remove(doc)}
                        >
                          {operation === "delete" ? t("materials.deleting") : t("materials.confirmDelete")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.dangerItem}
                          onClick={() => setConfirmId(doc.id)}
                        >
                          <Trash2 size={13} aria-hidden />
                          <span>{t("materials.deleteMaterial")}</span>
                        </button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        ) : (
          /* 列表视图（严格对齐图 2） */
          <div className={styles.listTable}>
            <div className={styles.listHead}>
              <span>{t("materials.name")}</span>
              <span>{t("materials.recentActivity")}</span>
            </div>
            <ul className={styles.listBody}>
              {scopeKey !== undefined && creating && (
                <li className={styles.listRow}>
                  <div className={styles.listRowMain}>
                    <Folder size={15} className={styles.iconOffice} aria-hidden />
                    <FolderNameInput ariaLabel={t("materials.newFolder")} onSubmit={async (name) => {
                      if (await folders.createFolder(name)) setCreating(false);
                    }} onCancel={() => setCreating(false)} />
                  </div>
                </li>
              )}
              {scopeKey !== undefined && folders.children().map((folder) => (
                <li key={folder.id} data-keep-panel className={cx(styles.listRow, dropTarget === folder.id && styles.dropTarget)}
                  draggable onDragStart={(event) => startDrag(event, "folder", folder.id)} {...dropProps(folder.id)}>
                  <div className={styles.listRowMain} onClick={() => folders.setCurrentId(folder.id)}>
                    <input type="checkbox" className={folderStyles.check}
                      aria-label={t("materials.selectItem", { name: folder.name })}
                      checked={folders.selectedFolders.has(folder.id)}
                      onClick={(event) => event.stopPropagation()}
                      onChange={() => folders.toggleFolder(folder.id)} />
                    <Folder size={15} className={styles.iconOffice} aria-hidden />
                    {folders.renamingId === folder.id ? (
                      <span onClick={(event) => event.stopPropagation()}>
                        <FolderNameInput initial={folder.name} ariaLabel={t("materials.renameFolder")}
                          onSubmit={(name) => void folders.renameFolder(folder.id, name)}
                          onCancel={() => folders.setRenamingId(null)} />
                      </span>
                    ) : (
                      <span className={styles.listRowTitle}>{folder.name}</span>
                    )}
                    <span className={styles.scopeBadge}>{tx("文件夹")}</span>
                  </div>
                  <div className={styles.listRowRight}>
                    <span className={styles.listRowTime}>{formatRelativeTime(folder.createdAt, lang)}</span>
                    {folderMenu(folder)}
                  </div>
                </li>
              ))}
              {filteredDocs.map((doc) => {
                const space = doc.subjectId ? subjectMap[doc.subjectId] : null;
                return (
                  <li key={doc.id} data-keep-panel className={cx(styles.listRow, menuDocId === doc.id && styles.cardMenuOpen)}
                    draggable={scopeKey !== undefined} onDragStart={(event) => startDrag(event, "material", doc.id)}>
                    <div
                      className={styles.listRowMain}
                      onClick={() => {
                        setMenuDocId(null);
                        setPreviewDoc(doc);
                      }}
                    >
                      {scopeKey !== undefined && (
                        <input type="checkbox" className={folderStyles.check}
                          aria-label={t("materials.selectItem", { name: doc.title })}
                          checked={folders.selectedMaterials.has(doc.id)}
                          onClick={(event) => event.stopPropagation()}
                          onChange={() => folders.toggleMaterial(doc.id)} />
                      )}
                      <FileKindIcon kind={doc.kind} size="sm" />
                      <span className={styles.listRowTitle}>{doc.title}</span>
                      <span className={styles.scopeBadge}>{space ? space.name : t("materials.general")}</span>
                      <span className={styles.listRowChunks}>
                        {doc.pageCount > 0 ? `${t("materials.pageCount", { count: doc.pageCount })} · ` : ""}
                        {doc.recognizing ? tx("图片识别中") : t("materials.chunks", { count: doc.chunkCount })}
                      </span>
                    </div>

                    <div className={styles.listRowRight}>
                      <span className={styles.listRowTime}>{formatRelativeTime(doc.createdAt, lang)}</span>
                      <button
                        type="button"
                        className={styles.rowMoreBtn}
                        aria-label={t("materials.moreActions", { title: doc.title })}
                        data-doc-menu-trigger
                        onClick={() => setMenuDocId(menuDocId === doc.id ? null : doc.id)}
                      >
                        <MoreHorizontal size={15} />
                      </button>
                    </div>

                    {menuDocId === doc.id && (
                      <div ref={docMenuRef} className={styles.docMenu} role="menu">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const baseTitle = doc.title.replace(/\.(pdf|md|txt)$/i, "");
                            setMenuDocId(null);
                            setQuery(baseTitle);
                            void searchContent(undefined, baseTitle);
                          }}
                        >
                          {t("materials.searchSnippets")}
                        </button>
                        {moveAction(doc)}
                        {confirmId === doc.id ? (
                          <button
                            type="button"
                            role="menuitem"
                            className={styles.dangerItem}
                            disabled={Boolean(operation)}
                            onClick={() => void remove(doc)}
                          >
                            {operation === "delete" ? t("materials.deleting") : t("materials.confirmDelete")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            role="menuitem"
                            className={styles.dangerItem}
                            onClick={() => setConfirmId(doc.id)}
                          >
                            <Trash2 size={13} aria-hidden />
                            <span>{t("materials.deleteMaterial")}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
      <MaterialPreviewPanel material={previewDoc} onClose={() => setPreviewDoc(null)} />
      <Leave>{movingDoc && (
        <MaterialMoveDialog
          material={movingDoc}
          subjectId={movingDoc.subjectId ?? null}
          folders={folders.folders}
          loadFolders={(target) => target === null ? client.folders({ general: true }) : client.folders({ subjectId: target })}
          subjects={subjects}
          onClose={() => setMovingDoc((current) => current?.id === movingDoc.id ? null : current)}
          onMove={(targetId, folderId) => moveDocument(movingDoc, targetId, folderId ?? null)}
        />
      )}</Leave>
      <Leave>{batchMoving && (
        <MaterialMoveDialog
          subjectId={scopeKey ?? null}
          materialIds={[...folders.selectedMaterials]}
          folderIds={[...folders.selectedFolders]}
          folders={folders.folders}
          loadFolders={(target) => target === null ? client.folders({ general: true }) : client.folders({ subjectId: target })}
          subjects={subjects}
          onClose={() => setBatchMoving(false)}
          onMove={async (targetId, folderId) => {
            await folders.moveSelection([...folders.selectedMaterials], [...folders.selectedFolders], folderId ?? null, targetId, true);
            setBatchMoving(false);
          }}
        />
      )}</Leave>
      <Leave>{folders.movingFolder && (
        <MaterialMoveDialog
          folder={folders.movingFolder}
          subjectId={scopeKey ?? null}
          folders={folders.folders}
          subjects={subjects}
          onClose={() => folders.setMovingFolder(null)}
          onMove={async (_targetId, folderId) => { await folders.moveFolder(folders.movingFolder!.id, folderId ?? null, true); }}
        />
      )}</Leave>
      <Leave>{folders.deletingFolder && (
        <FolderDeleteDialog
          folder={folders.deletingFolder}
          materialCount={folders.materialCount(folders.deletingFolder.id, documents)}
          onCancel={() => folders.setDeletingFolder(null)}
          onDelete={async (mode) => { await folders.deleteFolder(folders.deletingFolder!.id, mode, true); }}
        />
      )}</Leave>
      </div>
    </section>
  );
}
