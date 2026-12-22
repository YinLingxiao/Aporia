const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  MIN_WIDTH,
  MIN_HEIGHT,
  isRectVisibleOnDisplays,
  normalizeWindowState,
  loadWindowState,
  saveWindowState,
  createWindowStateController,
} = require('../../desktop/window-state');

const primaryDisplay = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };

test('corrupted or missing window-state files fall back to defaults without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-winstate-'));
  try {
    const file = path.join(dir, 'window-state.json');
    assert.deepEqual(loadWindowState(file, { fs, displays: [primaryDisplay] }), {
      width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, isMaximized: false,
    });
    for (const bad of ['', '{broken', '[]', '"str"', 'null', '{"width":-10,"height":800}']) {
      fs.writeFileSync(file, bad, 'utf8');
      assert.deepEqual(loadWindowState(file, { fs, displays: [primaryDisplay] }), {
        width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, isMaximized: false,
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('window bounds persist and fall back to centered defaults when off-screen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-winstate-'));
  try {
    const file = path.join(dir, 'nested', 'window-state.json');
    saveWindowState(file, { x: 120, y: 80, width: 1360, height: 860, isMaximized: true }, { fs, path });
    assert.deepEqual(loadWindowState(file, { fs, displays: [primaryDisplay] }), {
      x: 120, y: 80, width: 1360, height: 860, isMaximized: true,
    });

    // 副屏拔掉后坐标在主屏外：回退默认尺寸并去掉 x/y，但保留最大化状态。
    saveWindowState(file, { x: 2400, y: 120, width: 1300, height: 840, isMaximized: true }, { fs, path });
    assert.deepEqual(loadWindowState(file, { fs, displays: [primaryDisplay] }), {
      width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, isMaximized: true,
    });

    // 标题栏跑出屏幕上沿（y < area.y - 20）也视为不可见。
    assert.equal(isRectVisibleOnDisplays({ x: 100, y: -120, width: 1000, height: 700 }, [primaryDisplay]), false);
    assert.deepEqual(normalizeWindowState({ width: 500, height: 300, isMaximized: false }, [primaryDisplay]), {
      width: MIN_WIDTH, height: MIN_HEIGHT, isMaximized: false,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeWindow({ visible = false, minimized = false, maximized = false, normalBounds = { x: 100, y: 80, width: 1200, height: 760 } } = {}) {
  const win = new EventEmitter();
  win._visible = visible;
  win._minimized = minimized;
  win._maximized = maximized;
  win._normalBounds = normalBounds;
  win.isDestroyed = () => false;
  win.isVisible = () => win._visible;
  win.isMinimized = () => win._minimized;
  win.isMaximized = () => win._maximized;
  win.isFullScreen = () => false;
  win.getNormalBounds = () => ({ ...win._normalBounds });
  return win;
}

test('hidden startup defers maximize until first real show and tray restore keeps maximized state', () => {
  const saved = [];
  const controller = createWindowStateController({
    state: { x: 100, y: 80, width: 1200, height: 760, isMaximized: true },
    onSave: (next) => saved.push(next),
    debounceMs: 0,
    setTimeoutFn: (fn) => { fn(); return 1; },
    clearTimeoutFn: () => {},
  });
  const win = fakeWindow({ visible: false, maximized: false });
  controller.attach(win);

  // 隐藏启动期间：unmaximize/resize 等事件不会覆盖已记录的最大化状态和正常尺寸。
  win.emit('unmaximize');
  win._normalBounds = { x: 0, y: 0, width: 600, height: 400 };
  win.emit('resize');
  assert.deepEqual(controller.getState(), { x: 100, y: 80, width: 1200, height: 760, isMaximized: true });

  // 首次真正显示时返回 true，提示主进程调用 maximize()；第二次若已最大化则不再重复调用。
  assert.equal(controller.shouldMaximizeOnShow(false), true);
  win._maximized = true;
  win._visible = true;
  win.emit('show');
  assert.equal(controller.shouldMaximizeOnShow(true), false);

  // 最小化到托盘前先抓状态并落盘；隐藏期间即使系统丢掉最大化标志，恢复时仍补回最大化。
  controller.captureAndFlush(win);
  assert.equal(saved.at(-1).isMaximized, true);
  win._visible = false;
  win._maximized = false;
  win.emit('unmaximize');
  assert.equal(controller.getState().isMaximized, true);
  assert.equal(controller.shouldMaximizeOnShow(false), true);

  // 可见状态下用户主动还原并拖动窗口：记录 unmaximize 与新的正常尺寸。
  win._visible = true;
  win._maximized = true;
  win.emit('show');
  win._maximized = false;
  win._normalBounds = { x: 200, y: 120, width: 1100, height: 700 };
  win.emit('unmaximize');
  assert.deepEqual(controller.getState(), { x: 200, y: 120, width: 1100, height: 700, isMaximized: false });
  assert.equal(saved.at(-1).isMaximized, false);
  assert.equal(saved.at(-1).x, 200);
});

test('desktop main.js never calls maximize while creating a hidden window and wires state persistence', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../desktop/main.js'), 'utf8');
  const createFn = main.match(/function createMainWindow\(\) \{([\s\S]*?)\n\}/)[1];
  assert.doesNotMatch(createFn, /\.maximize\(/);
  assert.match(createFn, /loadWindowState\(/);
  assert.match(createFn, /windowState\.attach\(mainWindow\)/);
  const showFn = main.match(/function showMain\(\) \{([\s\S]*?)\n\}/)[1];
  assert.match(showFn, /shouldMaximizeOnShow\(mainWindow\.isMaximized\(\)\)/);
  assert.match(showFn, /mainWindow\.maximize\(\)/);
  assert.match(main, /function hideMainToTray\(\) \{[\s\S]*windowState\?\.captureAndFlush\(mainWindow\)/);
  assert.match(main, /app\.on\("before-quit"[\s\S]*windowState\?\.captureAndFlush\(mainWindow\)/);
});
