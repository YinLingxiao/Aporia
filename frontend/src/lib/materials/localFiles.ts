/**
 * 电脑上的原文件（仅桌面端）：记住上传的文件在哪里，AI 改完后由用户点一下写回去。
 *
 * 路径只由桌面主进程掌握：页面交出的是用户亲手选的 File 对象或资料 / 文件 id，从不传路径字符串。
 * 浏览器里没有这个能力，相关入口都不显示。
 */

export type LocalFileState =
  /** 没有对应的原文件（浏览器上传、截图粘贴、AI 新建的文件……） */
  | "none"
  /** 可以写回 */
  | "ready"
  /** 原文件已经是这个版本，可以撤销 */
  | "written"
  /** 在它的基础上接着改出来的版本已经写回，这一版不用再管 */
  | "superseded"
  /** 原文件后来被改过，写回会盖掉那些修改 */
  | "changed"
  /** 原文件被移动或删除 */
  | "missing"
  /** 正被其他程序打开，或者没有写入权限 */
  | "busy"
  | "failed";

export interface LocalFileStatus {
  state: LocalFileState;
  /** 原文件的完整位置，只用来显示 */
  path?: string;
  /** written 时：能不能撤销（备份还在） */
  undoable?: boolean;
}

export interface LocalFilesBridge {
  link: (file: File, materialId: string) => Promise<boolean>;
  sync: (materialIds: string[]) => Promise<string[]>;
  status: (fileId: string) => Promise<LocalFileStatus>;
  writeBack: (fileId: string) => Promise<LocalFileStatus>;
  undo: (fileId: string) => Promise<LocalFileStatus>;
}

const SYNC_WAIT_MS = 5000;

export function localFiles(): LocalFilesBridge | undefined {
  return typeof window === "undefined" ? undefined : window.knowgap?.localFiles;
}

export function canLinkLocalFiles(): boolean {
  return Boolean(localFiles());
}

/** 上传成功后记住原文件的位置；记不住不影响上传。 */
export function linkLocalFile(file: File, materialId: string): void {
  void localFiles()?.link(file, materialId).catch(() => undefined);
}

/** 发消息前：用户在电脑上改过的原文件，先把新内容读进来。读不到或太慢就用已有的。 */
export async function syncLocalFiles(materialIds: string[]): Promise<void> {
  const bridge = localFiles();
  if (!bridge || materialIds.length === 0) return;
  await Promise.race([
    bridge.sync(materialIds).catch(() => []),
    new Promise((resolve) => window.setTimeout(resolve, SYNC_WAIT_MS)),
  ]);
}
