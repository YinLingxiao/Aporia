// 改动卡片：逐条对照、写回原文件、撤销；图片识别的轮询与发送前同步。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const ts = require('typescript');
const { act, all, dispatch, mount } = require('./component-dom.cjs');

const root = path.resolve(__dirname, '../src');

const cache = new Map();
const stubs = {
  '@/components/LanguageProvider': {
    useI18n: () => ({ tx: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) }),
  },
  '@/lib/cx': { cx: (...parts) => parts.filter(Boolean).join(' ') },
  '@/lib/chat/api': { chatApi: { downloadFile: async () => {} } },
};
function load(name) {
  const file = ['.ts', '.tsx'].map((extension) => path.join(root, name + extension)).find((item) => fs.existsSync(item));
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} };
  cache.set(file, module);
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('module', 'exports', 'require', js)(module, module.exports, (id) => {
    if (id.endsWith('.css')) return { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
    if (stubs[id]) return stubs[id];
    if (id.startsWith('@/')) return load(id.slice(2));
    if (id.startsWith('.')) return load(path.relative(root, path.resolve(path.dirname(file), id)));
    return require(id);
  });
  return module.exports;
}

/** 渲染一组生成的文件；bridge 是桌面端能力，浏览器里没有 */
async function show(t, files, bridge) {
  const { GeneratedFiles } = load('components/chat/GeneratedFiles');
  const host = await mount(t, React.createElement(function Page() {
    if (bridge) window.knowgap = { localFiles: bridge };
    return React.createElement(GeneratedFiles, { files });
  }));
  const tags = (name) => all(host, (node) => node.tagName === name);
  const role = (name) => all(host, (node) => node.getAttribute('role') === name);
  const button = (text) => tags('BUTTON').find((item) => item.textContent.includes(text));
  return { host, tags, role, button, click: (text) => act(() => dispatch(button(text), 'click')), text: () => host.textContent };
}

const change = (label, before = '', after = '') => ({ label, before, after });
const edited = (extra = {}) => ({
  id: 'f1', name: '报告（修改版）.docx', kind: 'docx', size: 2048, rootId: 'm1', lost: [],
  changes: [change('替换「A」1 处', 'A', 'B'), change('在末尾追加内容', '', 'C'), change('删除「D」', 'D')], ...extra,
});

test('the card lists what changed and offers no write-back in a browser', async (t) => {
  const card = await show(t, [edited(), { id: 'n', name: 'a.md', kind: 'md', size: 9 }]);
  assert.equal(card.role('listitem').length, 2);
  assert.equal(card.tags('DEL')[0].textContent, 'A');
  assert.equal(card.tags('INS')[0].textContent, 'B');
  assert.equal(card.tags('LI').length, 2);
  await card.click('还有 1 处改动');
  assert.equal(card.tags('LI').length, 3);
  assert.equal(card.button('写回原文件'), undefined);
});

test('long text and long lists can always be read in full before writing back', async (t) => {
  const long = '很长的一段'.repeat(40);
  const card = await show(t, [edited({ changes: [change('替换「A」1 处', long, 'B')], changeCount: 1 }),
    edited({ id: 'f2', changeCount: 70 })]);
  const clamped = () => all(card.host, (node) => (node.getAttribute('class') ?? '').includes('clamped')).length;
  const total = clamped();
  await card.click('展开全文');
  assert.equal(clamped(), total - 2);
  assert.ok(card.tags('DEL')[0].textContent === long);
  await card.click('还有 68 处改动');
  assert.ok(card.text().includes('还有 67 处没有列出'));
});

test('only the last version of the same file is shown within a reply', () => {
  const { isSuperseded } = load('components/chat/EditedFile');
  const [first, second, third] = edited().changes;
  const one = edited({ id: 'a', changes: [first] });
  assert.equal(isSuperseded(one, [edited({ id: 'b', changes: [first, second] })]), true);
  assert.equal(isSuperseded(one, [edited({ id: 'b', changes: [third] })]), false); // 从原文件另起一版：两版都留着
  assert.equal(isSuperseded(one, [edited({ id: 'b', rootId: 'm2', changes: [first, second] })]), false);
  assert.equal(isSuperseded(one, []), false);
});

test('write back happens only on click, then can be undone', async (t) => {
  const calls = [];
  let written = false;
  const now = () => ({ state: written ? 'written' : 'ready', undoable: written, path: 'D:\\课程\\报告.docx' });
  const card = await show(t, [edited()], {
    status: async () => now(),
    writeBack: async (id) => { calls.push(['write', id]); written = true; return now(); },
    undo: async (id) => { calls.push(['undo', id]); written = false; return now(); },
  });
  assert.deepEqual(calls, []);
  assert.ok(card.text().includes('D:\\课程\\报告.docx'));
  await card.click('写回原文件');
  assert.ok(card.role('status')[0].textContent.includes('已写回原文件'));
  assert.ok(card.text().includes('D:\\课程\\报告.docx'));
  await card.click('撤销');
  assert.ok(card.button('写回原文件'));
  assert.deepEqual(calls, [['write', 'f1'], ['undo', 'f1']]);
});

test('writing back a later version updates the earlier card of the same file', async (t) => {
  const states = { f1: 'written', f2: 'ready' };
  const card = await show(t, [edited(), edited({ id: 'f2', changes: [change('在末尾追加内容', '', 'E')] })], {
    status: async (id) => ({ state: states[id], undoable: true, path: 'D:\\a.docx' }),
    writeBack: async () => { Object.assign(states, { f1: 'superseded', f2: 'written' }); return { state: 'written', undoable: true }; },
  });
  await card.click('写回原文件');
  assert.ok(card.text().includes('后面接着改的版本已经写回原文件'));
  assert.equal(card.tags('BUTTON').filter((item) => item.textContent.includes('撤销')).length, 1);
});

for (const [state, reason] of [['changed', '写回会盖掉那些修改'], ['missing', '已经移动或删除']]) {
  test(`a ${state} original explains itself instead of offering write-back`, async (t) => {
    const card = await show(t, [edited()], { status: async () => ({ state, path: 'D:\\a.docx' }) });
    assert.ok(card.text().includes(reason));
    assert.equal(card.button('写回原文件'), undefined);
  });
}

test('a busy file can be retried, and a failure says the original is intact', async (t) => {
  const card = await show(t, [edited()], {
    status: async () => ({ state: 'busy', path: 'D:\\a.docx' }), writeBack: async () => { throw new Error('x'); },
  });
  assert.ok(card.text().includes('关掉 Word'));
  await card.click('写回原文件');
  assert.ok(card.text().includes('原文件没有改动'));
  assert.ok(card.button('写回原文件'));
});

test('sheets that lost content say so', async (t) => {
  const card = await show(t, [edited({ lost: ['图表', '宏'] })]);
  assert.ok(card.text().includes('原表里的图表、宏没能完整保留'));
});

test('files quoted in the conversation are refreshed before sending, and only on the desktop', async (t) => {
  const { withFreshFiles } = load('lib/chat/attachments');
  await mount(t, null);
  const order = [];
  const send = async (value) => { order.push(value); return value; };
  assert.equal(withFreshFiles('x', [], send), send);
  window.knowgap = { localFiles: { sync: async (ids) => { order.push(ids); return []; } } };
  const messages = [
    { role: 'user', content: '[[file:m1|a.docx]]\n看看' }, { role: 'assistant', content: '[[file:m9|x.docx]]' },
    { role: 'user', content: '[[file:m1|a.docx]]\n再看看' },
  ];
  assert.equal(await withFreshFiles('[[file:m2|b.docx]]\n改一下', messages, send)('ok'), 'ok');
  assert.deepEqual(order, [['m2', 'm1'], 'ok']);
  // 同步失败不影响发消息
  window.knowgap = { localFiles: { sync: async () => { throw new Error('x'); } } };
  assert.equal(await withFreshFiles('', messages, send)('again'), 'again');
});

test('polling stops as soon as recognition is finished', async (t) => {
  const { usePollWhile } = load('lib/materials/recognition');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ticks = 0;
  let setActive;
  await mount(t, React.createElement(function Probe() {
    const [active, set] = React.useState(true);
    setActive = set;
    usePollWhile(active, async () => { ticks += 1; });
    return null;
  }));
  await act(() => t.mock.timers.tick(1500));
  await act(() => t.mock.timers.tick(1500));
  assert.equal(ticks, 2);
  await act(() => setActive(false));
  await act(() => t.mock.timers.tick(9000));
  assert.equal(ticks, 2);
});
