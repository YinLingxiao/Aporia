const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const { resolveI18n } = require('./i18n-support.cjs');

const root = path.resolve(__dirname, '../src');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const css = { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
const ButtonStub = (props) => React.createElement('button', props, props.children);
const SettingsSelectStub = (props) => React.createElement('select', props);
const cx = (...values) => values.filter(Boolean).join(' ');
const settle = () => new Promise((resolve) => setImmediate(resolve));

function loadTs(file, dependencies = {}, globals = {}) {
  const source = read(file);
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const mod = { exports: {} };
  const names = Object.keys(globals);
  new Function('module', 'exports', 'require', ...names, js)(
    mod,
    mod.exports,
    (name) => {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      if (resolveI18n(name)) return resolveI18n(name);
      if (name.endsWith('.css')) return css;
      if (name === 'react/jsx-runtime' || name === 'lucide-react') return require(name);
      if (name === '@/lib/cx') return { cx };
      return new Proxy({}, { get: () => () => null });
    },
    ...names.map((name) => globals[name]),
  );
  return mod.exports;
}

function createHarness() {
  const slots = [];
  let cursor = 0;
  let effects = [];
  let dirty = false;
  const changed = (before, after) => !before || !after || after.some((value, index) => !Object.is(value, before[index]));
  const useMemo = (create, deps) => {
    const index = cursor++;
    if (!slots[index] || changed(slots[index].deps, deps)) slots[index] = { value: create(), deps };
    return slots[index].value;
  };
  return {
    react: {
      ...React,
      useId: () => 'test-id',
      useState(initial) {
        const index = cursor++;
        if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
        return [slots[index].value, (update) => {
          const value = typeof update === 'function' ? update(slots[index].value) : update;
          if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
        }];
      },
      useRef: (current) => useMemo(() => ({ current }), []),
      useMemo,
      useCallback: (callback, deps) => useMemo(() => callback, deps),
      useEffect(effect, deps) {
        const index = cursor++;
        if (!slots[index] || changed(slots[index].deps, deps)) {
          const previous = slots[index];
          slots[index] = { deps, cleanup: previous?.cleanup };
          effects.push(() => {
            slots[index].cleanup?.();
            slots[index].cleanup = effect();
          });
        }
      },
    },
    render(component, props) {
      let tree;
      let passes = 0;
      do {
        assert.ok(++passes < 20, 'render/effect loop must settle');
        cursor = 0;
        dirty = false;
        tree = component(props);
        const pending = effects;
        effects = [];
        pending.forEach((effect) => effect());
      } while (dirty);
      return tree;
    },
    unmount() { slots.forEach((slot) => slot.cleanup?.()); },
  };
}

function findAll(node, predicate) {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, predicate));
  if (!React.isValidElement(node)) return [];
  return [...(predicate(node) ? [node] : []), ...findAll(node.props?.children, predicate)];
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (React.isValidElement(node)) return textOf(node.props?.children);
  return '';
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('ModelAccessCard saveAndTest shows verifying -> connected, avoids duplicate errors, and suppresses double tests', async () => {
  const provider = {
    id: 'p1', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', enabled: true, hasApiKey: true, authMode: 'api_key',
    models: [{ id: 'deepseek-chat', name: 'deepseek-chat', enabled: true }],
  };
  const catalog = [{ key: 'p1/deepseek-chat', providerId: 'p1', providerName: 'DeepSeek', id: 'deepseek-chat', name: 'deepseek-chat' }];
  const client = {
    listProviders: async () => [provider],
    listSelectableModels: async () => catalog,
    // 故意返回缺失的默认模型，触发 reload 内的自动挑选逻辑（picked = true）。
    getDefaultModel: async () => ({ key: null }),
    setDefaultModel: async (key) => ({ key }),
    updateProvider: async () => provider,
  };
  const savedFlags = [];
  const pendingTest = deferred();
  let testCalls = 0;
  const h = createHarness();
  const { ModelAccessCard } = loadTs('components/settings/ModelAccessCard.tsx', {
    react: h.react,
    '../ui/Button': { Button: ButtonStub },
    './EditorDialog': { EditorDialog: () => null },
    './ProviderEditor': { ProviderEditor: () => null },
    './ProviderList': { ProviderList: () => null },
    './SettingsSelect': { SettingsSelect: SettingsSelectStub },
    '@/lib/api/errors': { toApiError: (e) => ({ message: e?.message || 'err' }) },
    '@/lib/api/model-library': {
      MODELS_CHANGED_EVENT: 'knowgap:models-changed',
      modelLibraryApi: client,
      parseModelKey: (key) => ({ providerId: key.split('/')[0], modelId: key.split('/')[1] }),
    },
    '@/lib/config': { API_BASE_URL: 'http://127.0.0.1:8000' },
    '@/lib/modelProviders': { hostOf: () => '127.0.0.1:8000' },
  }, {
    window: { dispatchEvent: () => true },
  });

  const props = {
    source: 'api',
    health: 'online',
    signal: { state: 'unavailable', at: 1, detail: '密钥无效' },
    setupError: '密钥无效',
    onCheckHealth: () => {},
    onConfigChange: (_status, saved) => savedFlags.push(saved),
    onTestModel: () => { testCalls += 1; return pendingTest.promise; },
    client,
  };

  let tree = h.render(ModelAccessCard, props);
  await settle();
  tree = h.render(ModelAccessCard, props);

  // 未点击前，虽然同时有 setupError 和 signal，只渲染一条报错。
  assert.equal(findAll(tree, (n) => n.props?.className?.includes('outcomeRow')).length, 1);

  savedFlags.length = 0;
  const saveBtn = findAll(tree, (n) => n.type === ButtonStub && textOf(n).includes('保存并测试'))[0];
  saveBtn.props.onClick();
  await settle();
  tree = h.render(ModelAccessCard, props);

  // reload 自动挑选时未触发 onConfigChange(saved=true)，只测了一次。
  assert.deepEqual(savedFlags, [false]);
  assert.equal(testCalls, 1);
  assert.match(textOf(tree), /正在验证连接…/);
  assert.equal(findAll(tree, (n) => n.props?.role === 'alert').length, 0);

  pendingTest.resolve({ ok: true, model: 'deepseek-chat' });
  await settle();
  tree = h.render(ModelAccessCard, props);
  assert.match(textOf(tree), /连接正常：deepseek-chat。/);
  assert.doesNotMatch(textOf(tree), /正在验证连接…|密钥无效/);

  // 失败时只显示一条错误。
  const failTest = deferred();
  const failProps = { ...props, onTestModel: () => failTest.promise };
  tree = h.render(ModelAccessCard, failProps);
  findAll(tree, (n) => n.type === ButtonStub && textOf(n).includes('保存并测试'))[0].props.onClick();
  await settle();
  failTest.resolve({ ok: false, error: '密钥无效' });
  await settle();
  tree = h.render(ModelAccessCard, failProps);
  assert.equal(findAll(tree, (n) => n.props?.role === 'alert').length, 1);
  assert.match(textOf(tree), /密钥无效/);

  // 切换默认模型时清掉旧结果；在途测试返回后不能再写回过期结果。
  const staleTest = deferred();
  const staleProps = { ...props, setupError: '', signal: { state: 'unknown' }, onTestModel: () => staleTest.promise };
  tree = h.render(ModelAccessCard, staleProps);
  findAll(tree, (n) => n.type === ButtonStub && textOf(n).includes('保存并测试'))[0].props.onClick();
  await settle();
  tree = h.render(ModelAccessCard, staleProps);
  const select = findAll(tree, (n) => n.type === SettingsSelectStub)[0];
  select.props.onChange('p1/deepseek-chat');
  await settle();
  staleTest.resolve({ ok: true, model: 'stale-model' });
  await settle();
  tree = h.render(ModelAccessCard, staleProps);
  // 切换默认模型仍走保存后的例行检查，否则首次配置会一直停在「未配置」。
  assert.equal(savedFlags.at(-1), true);
  assert.doesNotMatch(textOf(tree), /stale-model|密钥无效/);
  h.unmount();
});

test('ModelAccessCard without onTestModel does not claim connection succeeded', async () => {
  const provider = {
    id: 'p1', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', enabled: true, hasApiKey: true, authMode: 'api_key',
    models: [{ id: 'm1', name: 'm1', enabled: true }],
  };
  const catalog = [{ key: 'p1/m1', providerId: 'p1', providerName: 'DeepSeek', id: 'm1', name: 'm1' }];
  const client = {
    listProviders: async () => [provider],
    listSelectableModels: async () => catalog,
    getDefaultModel: async () => ({ key: 'p1/m1' }),
    setDefaultModel: async (key) => ({ key }),
    updateProvider: async () => provider,
  };
  const h = createHarness();
  const { ModelAccessCard } = loadTs('components/settings/ModelAccessCard.tsx', {
    react: h.react,
    '../ui/Button': { Button: ButtonStub },
    './EditorDialog': { EditorDialog: () => null },
    './ProviderEditor': { ProviderEditor: () => null },
    './ProviderList': { ProviderList: () => null },
    './SettingsSelect': { SettingsSelect: SettingsSelectStub },
    '@/lib/api/errors': { toApiError: (e) => ({ message: e?.message || 'err' }) },
    '@/lib/api/model-library': {
      MODELS_CHANGED_EVENT: 'knowgap:models-changed',
      modelLibraryApi: client,
      parseModelKey: (key) => ({ providerId: key.split('/')[0], modelId: key.split('/')[1] }),
    },
    '@/lib/config': { API_BASE_URL: 'http://127.0.0.1:8000' },
    '@/lib/modelProviders': { hostOf: () => '127.0.0.1:8000' },
  }, { window: { dispatchEvent: () => true } });

  const props = {
    source: 'api', health: 'online', signal: { state: 'unknown' },
    onCheckHealth: () => {}, onConfigChange: () => {}, client,
  };
  let tree = h.render(ModelAccessCard, props);
  await settle();
  tree = h.render(ModelAccessCard, props);
  findAll(tree, (n) => n.type === ButtonStub && textOf(n).includes('保存并测试'))[0].props.onClick();
  await settle();
  tree = h.render(ModelAccessCard, props);
  assert.match(textOf(tree), /已保存默认模型。/);
  assert.doesNotMatch(textOf(tree), /连接正常/);
  h.unmount();
});

test('ChatApp forces real test on explicit testModel without closing settings dialog', () => {
  const chatApp = read('components/chat/ChatApp.tsx');
  assert.match(chatApp, /if \(forceTest \|\| needsModelTest\.current\)/);
  assert.match(chatApp, /const closeOnSuccess = options\?\.closeOnSuccess \?\? \(fromSave && !forceTest\)/);
  assert.match(chatApp, /const testModel = useCallback\(\s*\(\) => checkModel\(\{ fromSave: true, forceTest: true, closeOnSuccess: false \}\)/);
  assert.match(chatApp, /if \(closeOnSuccess\) setSettingsOpen\(false\)/);
  assert.match(chatApp, /if \(forceTest\) needsModelTest\.current = true/);
});

test('SubjectPage menu closes on outside click and Escape (restoring focus), and resolved threads show 已解决', () => {
  const subjectPage = read('components/chat/SubjectPage.tsx');
  assert.match(subjectPage, /if \(!menu \|\| typeof document === "undefined"\) return;/);
  assert.match(subjectPage, /document\.addEventListener\("pointerdown", onPointerDown\)/);
  assert.match(subjectPage, /window\.addEventListener\("keydown", onKeyDown, true\)/);
  assert.match(subjectPage, /document\.removeEventListener\("pointerdown", onPointerDown\)/);
  assert.match(subjectPage, /window\.removeEventListener\("keydown", onKeyDown, true\)/);
  assert.match(subjectPage, /menuButtonRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(subjectPage, /!menuRef\.current\?\.contains\(target\) && !menuButtonRef\.current\?\.contains\(target\)/);

  // 面包屑和支线列表都优先显示「已解决」，而非残留的 executionStatus（「等待你」）。
  assert.match(subjectPage, /function threadStatusLabel\([\s\S]*if \(thread\.threadStatus === "resolved"\) return "已解决"/);
  assert.match(subjectPage, /tx\(threadStatusLabel\(threadSummary\)!\)/);
  assert.match(subjectPage, /const resolved = item\.threadStatus === "resolved";[\s\S]*threadStatusLabel\(item\) \?\? "空闲"/);
});

test('ConceptGraph expands labels when sparse, wraps to 2 lines within canvas, and keeps dense rings single-line', () => {
  const h = createHarness();
  const { labelOf, wrapLabelText } = loadTs('components/chat/ConceptGraph.tsx', {
    react: h.react,
    '@/lib/api/errors': {},
    '@/lib/chat/api': {},
    '@/lib/chat/conceptGraph': {},
    '@/lib/chat/insights': {},
  });

  // 稀疏外环（4 个节点）：允许折成两行显示更多字，且不超过画布边界。
  const outerRight = labelOf({ ring: 'outer', label: '二叉搜索树的平衡调整', x: 430 + 318, y: 430 }, 4, 1);
  assert.equal(outerRight.lines.length, 2);
  assert.ok(outerRight.text.replace('…', '').length > 6, `expected > 6 chars, got: ${outerRight.text}`);
  assert.ok(outerRight.x < 850);

  // 稀疏内环顶部节点：水平空间充足，直接显示超过 8 个字。
  const innerTop = labelOf({ ring: 'inner', label: '数据结构与算法核心基础', x: 430, y: 430 - 132 }, 2, 1);
  assert.ok(innerTop.text.replace('…', '').length >= 10, `expected >= 10 chars, got: ${innerTop.text}`);

  // 混合英文/数字比纯汉字显示更多字符。
  const mixed = wrapLabelText('TCP/IP协议栈分层模型', 6, 1);
  assert.ok(mixed.lines[0].replace('…', '').length > 6, `expected > 6 chars for mixed text, got: ${mixed.lines[0]}`);

  // 密集环（24 个节点，窄面板）：保持单行，不比原来更挤。
  const dense = labelOf({ ring: 'inner', label: '非常非常长的节点名称示例', x: 430 + 132, y: 430 }, 24, 1.6);
  assert.equal(dense.lines.length, 1);
  assert.equal(dense.truncated, true);

  // 窄面板（ink 高）保持单行，免得两行加小标压到邻环。
  const narrow = labelOf({ ring: 'inner', label: '顺序栈的 top 指针', x: 430 - 125, y: 430 - 40 }, 5, 2.4);
  assert.equal(narrow.lines.length, 1);
  assert.ok(narrow.text.startsWith('顺序栈的'), `不能比旧版的 4 个字更短: ${narrow.text}`);

  // 括号整体换行；放不下时不留半个括号。
  assert.deepEqual(wrapLabelText('循环队列判满（演示）', 8, 2).lines, ['循环队列判满', '（演示）']);
  assert.deepEqual(wrapLabelText('栈是后进先出（演示）', 4, 2).lines, ['栈是后进', '先出…']);

  // 宽窄面板、疏密不同都不能让显示出来的字互相压住，也不能压住圆点；误区优先占位。
  const { placeLabels } = loadTs('components/chat/ConceptGraph.tsx', {
    react: h.react, '@/lib/api/errors': {}, '@/lib/chat/api': {}, '@/lib/chat/conceptGraph': {}, '@/lib/chat/insights': {},
  });
  const R = { inner: 132, mid: 230, outer: 318 };
  const ring = (name, kind, n) => Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
    return { id: `${name}-${i}`, kind, ring: name, label: '循环队列判满条件（演示）', x: 430 + Math.cos(a) * R[name], y: 430 + Math.sin(a) * R[name] };
  });
  const units = (text) => Array.from(text).reduce((sum, c) => sum + (c.charCodeAt(0) > 127 ? 1 : 0.58), 0);
  for (const ink of [1, 1.6, 2.4]) {
    for (const [a, b, c] of [[1, 1, 1], [5, 4, 6], [12, 10, 12]]) {
      const nodes = [...ring('inner', 'mastery', a), ...ring('mid', 'misconception', b), ...ring('outer', 'fog', c)];
      const placed = placeLabels(nodes, ink, 90);
      assert.equal(placed.size, nodes.length);
      const boxes = [...placed.values()].filter((item) => item.visible).map(({ label: l }) => {
        const w = Math.max(...l.lines.map(units)) * 11 * ink;
        return [l.x - (l.anchor === 'end' ? w : l.anchor === 'middle' ? w / 2 : 0), l.y - l.lineHeight / 2, w, l.lineHeight * l.lines.length];
      });
      const dots = nodes.map((n) => { const r = placed.get(n.id).label.dot; return [n.x - r, n.y - r, r * 2, r * 2]; });
      boxes.forEach((p, i) => {
        assert.ok(p[0] >= 0 && p[0] + p[2] <= 860, '标签不出画布');
        for (const q of [...boxes.slice(i + 1), ...dots]) {
          assert.ok(!(p[0] < q[0] + q[2] && q[0] < p[0] + p[2] && p[1] < q[1] + q[3] && q[1] < p[1] + p[3]), `ink ${ink} 有重叠`);
        }
      });
      const seen = (prefix) => nodes.filter((n) => n.id.startsWith(prefix) && placed.get(n.id).visible).length;
      assert.ok(seen('mid') > 0, '误区至少要露出名字');
    }
  }

  // 键盘聚焦也会触发提示。
  const source = read('components/chat/ConceptGraph.tsx');
  assert.match(source, /onFocus=\{\(event\) =>/);
  assert.match(source, /onBlur=\{\(\) => setTip\(null\)\}/);
});

test('CheatSheet quiz answers default collapsed, expand reliably on print, restore user state, and tighten print CSS', () => {
  const { createPrintAnswerController } = loadTs('components/chat/CheatSheet.tsx', {
    react: { ...React, useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useEffect: () => {}, useCallback: (fn) => fn },
    'react-dom': { createPortal: (node) => node },
    '@/lib/api/errors': {},
    '@/lib/chat/insights': {},
    '../ui/Button': {},
    './Markdown': {},
  });

  // 默认收起：不含 <details ... open>
  const source = read('components/chat/CheatSheet.tsx');
  assert.doesNotMatch(source, /<details[^>]*\bopen\b/);
  assert.match(source, /window\.addEventListener\("beforeprint", printAnswers\.expand\)/);
  assert.match(source, /window\.addEventListener\("afterprint", printAnswers\.restore\)/);

  // 打印前展开全部；按钮 + beforeprint 连续触发时不覆盖原始状态；打印后精准还原用户手动展开项。
  const details = [{ open: false }, { open: true }, { open: false }];
  const ctrl = createPrintAnswerController(() => details);
  ctrl.expand();
  assert.deepEqual(details.map((d) => d.open), [true, true, true]);
  ctrl.expand();
  ctrl.restore();
  assert.deepEqual(details.map((d) => d.open), [false, true, false]);

  // 打印样式收紧页边距和间距，字号保持可读（>= 9px）。
  assert.match(source, /@page \{ size: A4; margin: 7mm 8mm; background: #fff; \}/);
  const cssText = read('components/chat/CheatSheet.module.css');
  const printBlock = cssText.slice(cssText.indexOf('@media print'));
  assert.match(printBlock, /\.qBody\s*\{[^}]*font-size:\s*9\.5px/);
  assert.match(printBlock, /\.list\s*\{[^}]*gap:\s*3px/);
  assert.match(printBlock, /\.sheetHead\s*\{[^}]*margin-bottom:\s*6px/);
});
