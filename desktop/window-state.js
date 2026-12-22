const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 900;
const MIN_HEIGHT = 600;
const MIN_VISIBLE_WIDTH = 120;
const MIN_VISIBLE_HEIGHT = 40;

function defaultWindowState(isMaximized = false) {
  return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, isMaximized: Boolean(isMaximized) };
}

function isFiniteInt(value) {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(Math.round(value));
}

function toInt(value) {
  return Math.round(value);
}

/** 判断窗口是否至少有一段可拖拽区域落在某个显示器的可用范围内。 */
function isRectVisibleOnDisplays(rect, displays) {
  if (!Array.isArray(displays) || displays.length === 0) return true;
  return displays.some((display) => {
    const area = display?.workArea ?? display?.bounds;
    if (!area || !isFiniteInt(area.x) || !isFiniteInt(area.y) || !isFiniteInt(area.width) || !isFiniteInt(area.height)) {
      return false;
    }
    const overlapX = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
    const overlapY = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
    const minX = Math.min(rect.width, MIN_VISIBLE_WIDTH);
    const minY = Math.min(rect.height, MIN_VISIBLE_HEIGHT);
    // 顶部不能严重跑出显示器上沿，否则用户无法拖动标题栏。
    return overlapX >= minX && overlapY >= minY && rect.y >= area.y - 20;
  });
}

function normalizeWindowState(raw, displays) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultWindowState();
  const isMaximized = raw.isMaximized === true;
  const validWidth = isFiniteInt(raw.width) && raw.width > 0;
  const validHeight = isFiniteInt(raw.height) && raw.height > 0;
  if (!validWidth || !validHeight) return defaultWindowState(isMaximized);

  const width = Math.max(MIN_WIDTH, toInt(raw.width));
  const height = Math.max(MIN_HEIGHT, toInt(raw.height));
  const hasPos = isFiniteInt(raw.x) && isFiniteInt(raw.y);
  if (!hasPos) return { width, height, isMaximized };

  const rect = { x: toInt(raw.x), y: toInt(raw.y), width, height };
  if (!isRectVisibleOnDisplays(rect, displays)) return defaultWindowState(isMaximized);
  return { ...rect, isMaximized };
}

function loadWindowState(filePath, { fs, displays }) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return normalizeWindowState(raw, displays);
  } catch {
    return defaultWindowState();
  }
}

function saveWindowState(filePath, state, { fs, path }) {
  try {
    const normalized = normalizeWindowState(state, []);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(normalized));
  } catch {
    // 写失败不影响窗口正常使用或退出。
  }
}

function readNormalBounds(win) {
  const bounds = typeof win.getNormalBounds === "function" ? win.getNormalBounds() : win.getBounds?.();
  if (!bounds || !isFiniteInt(bounds.x) || !isFiniteInt(bounds.y) || !isFiniteInt(bounds.width) || !isFiniteInt(bounds.height)) {
    return null;
  }
  if (bounds.width <= 0 || bounds.height <= 0) return null;
  return {
    x: toInt(bounds.x),
    y: toInt(bounds.y),
    width: Math.max(MIN_WIDTH, toInt(bounds.width)),
    height: Math.max(MIN_HEIGHT, toInt(bounds.height)),
  };
}

/**
 * 跟踪主窗口的正常尺寸/位置与最大化状态：
 * - 隐藏启动（--hidden）时绝不对隐藏窗口调用 maximize()，留到首次真正显示时再最大化；
 * - 最小化到托盘或隐藏期间不覆盖已保存的状态。
 */
function createWindowStateController({
  state,
  onSave,
  debounceMs = 300,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let current = { ...normalizeWindowState(state, []) };
  let pendingMaximize = Boolean(current.isMaximized);
  let hasShown = false;
  let timer = null;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  const flush = () => {
    cancelTimer();
    onSave({ ...current });
  };

  const scheduleSave = () => {
    cancelTimer();
    timer = setTimeoutFn(() => {
      timer = null;
      onSave({ ...current });
    }, debounceMs);
  };

  const captureNormalBounds = (win) => {
    const bounds = readNormalBounds(win);
    if (!bounds) return;
    current = { ...current, ...bounds };
  };

  const canTrack = (win) => (
    hasShown
    && win
    && !win.isDestroyed?.()
    && win.isVisible?.()
    && !win.isMinimized?.()
    && !win.isFullScreen?.()
  );

  const shouldMaximizeOnShow = (isWinMaximized) => {
    if (pendingMaximize) {
      pendingMaximize = false;
      return !isWinMaximized;
    }
    // 某些 Windows 场景下从托盘恢复会丢失最大化标志，按记录的状态补回。
    return Boolean(hasShown && current.isMaximized && !isWinMaximized);
  };

  const captureAndFlush = (win) => {
    if (canTrack(win)) {
      current.isMaximized = Boolean(win.isMaximized?.());
      if (!current.isMaximized) captureNormalBounds(win);
    }
    flush();
  };

  const attach = (win) => {
    win.on("show", () => {
      hasShown = true;
    });
    win.on("maximize", () => {
      if (!canTrack(win)) return;
      current.isMaximized = true;
      flush();
    });
    win.on("unmaximize", () => {
      if (!canTrack(win)) return;
      current.isMaximized = false;
      captureNormalBounds(win);
      flush();
    });
    const onBoundsChange = () => {
      if (!canTrack(win) || win.isMaximized?.()) return;
      captureNormalBounds(win);
      scheduleSave();
    };
    win.on("resize", onBoundsChange);
    win.on("move", onBoundsChange);
    win.on("close", () => {
      captureAndFlush(win);
    });
  };

  return {
    getState: () => ({ ...current }),
    shouldMaximizeOnShow,
    captureAndFlush,
    flush,
    dispose: cancelTimer,
    attach,
  };
}

module.exports = {
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  MIN_WIDTH,
  MIN_HEIGHT,
  isRectVisibleOnDisplays,
  normalizeWindowState,
  loadWindowState,
  saveWindowState,
  createWindowStateController,
};
