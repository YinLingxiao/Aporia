// 页面：接口字段、流式事件、改动标记、对话里的卡片、阅读页的撤销与接着聊、资料里的列表。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const ts = require('typescript');
const { act, all, dispatch, input, mount } = require('./component-dom.cjs');

const h = React.createElement;
const src = path.resolve(__dirname, '../src');
const read = (name) => fs.readFileSync(path.join(src, name), 'utf8').replace(/\r\n/g, '\n');
const tx = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const i18n = { useI18n: () => ({ t: (key) => key, tx, lang: 'zh' }) };
const empty = () => null;

/** 真的加载源文件，overrides 里列的换成替身；键是相对 src 的路径 */
function loader(overrides = {}) {
  const cache = new Map();
  const given = { 'components/LanguageProvider': i18n, 'lib/config': { API_BASE_URL: 'http://knowgap.test', DATA_SOURCE: 'api' }, ...overrides };
  const load = (name) => {
    if (given[name]) return given[name];
    const file = ['.ts', '.tsx', '/index.ts'].map((end) => path.join(src, name + end)).find((item) => fs.existsSync(item));
    if (!file) throw new Error(`找不到 ${name}`);
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    });
    new Function('module', 'exports', 'require', outputText)(module, module.exports, (id) => {
      if (id.endsWith('.css')) return { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
      if (id.startsWith('@/')) return load(id.slice(2));
      if (id.startsWith('.')) return load(path.relative(src, path.resolve(path.dirname(file), id)).replace(/\\/g, '/'));
      return require(id);
    });
    return module.exports;
  };
  return load;
}

const json = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const wirePage = { id: 'page-1', title: '提纲', content: '# 一', subject_id: 'ds', conversation_id: 'c1', created_at: 'a', updated_at: 'b',
  seq: 1, current_seq: 2, versions: [{ seq: 2, note: '在末尾补充', message_id: 'm2', created_at: 'b' }, { seq: 1, note: '', message_id: null, created_at: 'a' }] };

test('the page API maps wire fields and asks for the right version', async (t) => {
  const { pagesApi } = loader()('lib/chat/pagesApi');
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options = {}) => {
    calls.push(`${options.method ?? 'GET'} ${String(url).replace('http://knowgap.test', '')} ${options.body ?? ''}`.trim());
    if (options.method === 'DELETE') return json(null, 204);
    if (String(url).endsWith('/conversation')) return json({ conversation_id: 'c9' });
    return json(String(url).endsWith('/api/pages') ? [{ ...wirePage, excerpt: '开头' }] : wirePage);
  });
  const [item] = await pagesApi.list();
  assert.deepEqual([item.id, item.excerpt, item.subjectId, item.conversationId, item.updatedAt], ['page-1', '开头', 'ds', 'c1', 'b']);
  const page = await pagesApi.get('page-1', 1);
  assert.deepEqual([page.seq, page.currentSeq, page.content], [1, 2, '# 一']);
  assert.deepEqual(page.versions[0], { seq: 2, note: '在末尾补充', messageId: 'm2', createdAt: 'b' });
  await pagesApi.get('a/b');
  await pagesApi.useVersion('page-1', 1);
  await pagesApi.rename('page-1', '新名字');
  assert.equal(await pagesApi.conversation('page-1'), 'c9');
  await pagesApi.remove('page-1');
  assert.deepEqual(calls, ['GET /api/pages', 'GET /api/pages/page-1?seq=1', 'GET /api/pages/a%2Fb', 'POST /api/pages/page-1/version {"seq":1}',
    'PATCH /api/pages/page-1 {"title":"新名字"}', 'POST /api/pages/page-1/conversation', 'DELETE /api/pages/page-1']);
});

test('sending carries the open page, and the stream reports writing and the finished page', async (t) => {
  const { chatApi } = loader()('lib/chat/api');
  const ref = { id: 'page-1', title: '提纲', action: 'edited', changes: 2, excerpt: '# 一' };
  const bodies = [];
  t.mock.method(global, 'fetch', async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    if (String(_url).endsWith('/outbox')) return json({ id: 'q1' });
    const frames = [['tool_writing', { name: 'edit_page' }], ['page', ref], ['done', {}]];
    return new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const events = [];
  const signal = new AbortController().signal;
  globalThis.window = globalThis; // 读流时用它的定时器
  t.after(() => { delete globalThis.window; });
  await chatApi.sendMessage('c1', '改一下', 'req-1', (event) => events.push(event), signal, undefined, 'page-1');
  await chatApi.sendMessage('c1', '你好', 'req-2', (event) => events.push(event), signal);
  await chatApi.enqueue('c1', '再改', 'req-3', undefined, 'page-1');
  assert.deepEqual(bodies.map((body) => body.page_id), ['page-1', undefined, 'page-1']);
  assert.deepEqual(events.filter((event) => event.type === 'page')[0].page, ref);
  assert.equal(events.find((event) => event.type === 'tool_writing').name, 'edit_page');
});

test('only blocks whose text is new are marked, counting repeats', () => {
  const { changedBlocks } = loader()('lib/chat/pageChanges');
  const block = (textContent) => ({ textContent });
  const now = ['一', '同一句', '同一句', ' 换了  空格 ', '', '新的'].map(block);
  assert.deepEqual(changedBlocks(['一', '同一句', '换了 空格'], now).map((item) => item.textContent), ['同一句', '新的']);
});

test('a new page shows its opening, an edited one takes a single line, and both open the reader', async (t) => {
  const load = loader({ 'components/chat/Markdown': { Markdown: ({ text }) => h('p', null, text) } });
  const { PageCards } = load('components/pages/PageCards');
  const page = (id, action, changes = 0) => ({ id, title: `${id}页`, action, changes, excerpt: `${id}开头` });
  const host = await mount(t, h(PageCards, { pages: [page('a', 'created'), page('b', 'edited', 3)] }));
  const opened = [];
  window.addEventListener('knowgap:open-page', (event) => opened.push(event.detail.id));
  const [created, edited] = all(host, (node) => node.tagName === 'BUTTON');
  assert.match(created.textContent, /a页.*a开头/);
  assert.equal(edited.textContent, '已更新《b页》改了 3 处打开');
  await act(() => { dispatch(created, 'click'); dispatch(edited, 'click'); });
  assert.deepEqual(opened, ['a', 'b']);
});

// ---------------------------------------------------------------- 阅读页

const version = (seq, messageId = null) => ({ seq, note: seq > 1 ? `改动 ${seq}` : '', messageId, createdAt: '2026-12-25' });
const message = (extra) => ({ kind: 'text', status: 'complete', content: '', toolCalls: [], sources: [], pages: [], ...extra });

/** 一页三版，第 2、3 版都是最近那条回复改的 */
async function openReader(t, { fail, conversationId = 'c1', messages, stream = null } = {}) {
  const store = { current: 3, contents: { 1: ['旧的一句'], 2: ['旧的一句', '第二句'], 3: ['旧的一句', '第二句', '第三句'] }, versions: [version(3, 'r1'), version(2, 'r1'), version(1)] };
  const calls = [];
  const marked = [];
  const snapshot = (seq = store.current) => ({ id: 'p1', title: '提纲', content: store.contents[seq].join('\n'), subjectId: null, conversationId: state.conversationId,
    seq, currentSeq: store.current, versions: store.versions, createdAt: '', updatedAt: '' });
  const state = { conversationId, fail, composer: null, closed: 0, store, calls, marked };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { ApiError } = loader()('lib/api/errors');
  const load = loader({
    'lib/api/errors': { ApiError, toApiError: (error) => error },
    'lib/i18n/errors': { errorText: (error) => error.message },
    'lib/chat/pagesApi': { pagesApi: {
      get: async (_id, seq) => { await gate; if (state.fail) throw state.fail; return snapshot(seq); },
      useVersion: async (_id, seq) => { calls.push(`version ${seq}`); store.current = seq; return snapshot(); },
      conversation: async () => { calls.push('conversation'); state.conversationId = 'c-new'; return 'c-new'; },
    } },
    'hooks/useDismissablePanel': { useDismissablePanel: empty },
    'components/chat/Composer': { Composer: (props) => { state.composer = props; return h('textarea', { id: props.inputId }); } },
    'components/chat/Markdown': { Markdown: ({ text }) => h('p', null, text) },
    'components/chat/WorkingIndicator': { WorkingIndicator: ({ label }) => h('span', null, label) },
    'components/pages/PageMenu': { PageMenu: ({ label, children }) => h('div', { 'data-menu': label }, children(empty)) },
    'components/pages/usePageExport': {
      usePageExport: () => ({ busy: false, exportPage: async (page, kind) => calls.push(`export ${kind} ${page.seq}`), paper: null }),
      PageArticle: ({ title, content }) => h('article', null, h('h1', null, title), h('div', null, content.split('\n').map((line) => h('p', { key: line }, line)))),
    },
  });
  const { PageReader } = load('components/pages/PageReader');
  const drafts = new Map();
  let rerender;
  const thread = { loading: false, messages: messages ?? [
    message({ id: 'u1', role: 'user', content: '改两处' }),
    message({ id: 'r1', role: 'assistant', replyTo: 'u1', content: '**改好了**，看第二句。', pages: [{ id: 'p1', title: '提纲', action: 'edited', changes: 2, excerpt: '' }] }),
  ] };
  const chat = {
    messagesFor: (id) => (id ? thread : undefined), streamFor: () => stream, draftFor: (key) => drafts.get(key) ?? '',
    setDraftFor: (key, value) => { drafts.set(key, value); }, quoteFor: () => '', setQuoteFor: empty, clearQuote: empty, sendFailure: null,
    dismissSendFailure: empty, loadConversation: async (id) => { calls.push(`load ${id}`); }, modelKeyFor: () => null, setConversationModel: empty,
    sendTo: async (...args) => { calls.push(['send', ...args]); }, reviseTo: empty, stop: empty, regenerate: async (id) => { calls.push(`again ${id}`); }, decideTool: empty,
  };
  function Host() {
    const [, bump] = React.useState(0);
    rerender = () => bump((value) => value + 1);
    return h(PageReader, { id: 'p1', chat, sidebarOpen: true, onOpenSidebar: empty, onClose: () => { state.closed += 1; }, onNotify: (toast) => calls.push(toast.title),
      onOpenModels: empty, onOpenConversation: (id) => calls.push(`conversation page ${id}`) });
  }
  const host = await mount(t, h(Host));
  // 这个小 DOM 没有的几样：按标签取正文、列出子元素、播放高亮
  Object.defineProperties(Object.getPrototypeOf(host), {
    children: { configurable: true, get() { return this.childNodes.filter((node) => node.nodeType === 1); } },
    querySelector: { configurable: true, value(selector) {
      if (selector !== 'article > div') return null;
      const article = all(this, (node) => node.tagName === 'ARTICLE')[0];
      return article ? all(article, (node) => node.tagName === 'DIV')[0] : null;
    } },
    animate: { configurable: true, value() { marked.push(this.textContent); } },
    getBoundingClientRect: { configurable: true, value: () => ({ top: 0, bottom: 10 }) },
  });
  t.after(() => { for (const key of ['children', 'querySelector', 'animate', 'getBoundingClientRect']) delete Object.getPrototypeOf(host)[key]; });
  await act(() => release());
  const settle = () => act(() => new Promise((resolve) => setImmediate(resolve)));
  await settle();
  const button = (text) => all(host, (node) => node.tagName === 'BUTTON' && (node.textContent === text || node.getAttribute('aria-label') === text))[0];
  return Object.assign(state, {
    host, chat, thread, settle, button, text: () => host.textContent, refresh: async () => { await act(() => rerender()); await settle(); },
    click: async (text) => { await act(() => dispatch(button(text), 'click')); await settle(); },
    article: () => all(host, (node) => node.tagName === 'ARTICLE')[0].textContent,
  });
}

test('one reply can be undone as a whole and brought back', async (t) => {
  const page = await openReader(t);
  assert.match(page.text(), /改好了，看第二句。/, '记号不露出来');
  assert.match(page.text(), /改了 2 处/);
  await page.click('撤销');
  assert.equal(page.article(), '提纲旧的一句');
  assert.match(page.text(), /已撤销/);
  await page.click('恢复');
  assert.equal(page.article(), '提纲旧的一句第二句第三句');
  assert.deepEqual(page.calls, ['version 1', 'version 3']);
  assert.deepEqual(page.marked, ['第二句', '第三句'], '恢复回来的两句亮一下，撤销时没有新内容');
});

test('an edit made while reading replaces the text and marks what changed', async (t) => {
  const page = await openReader(t);
  page.store.contents[4] = ['旧的一句', '第二句改了', '第三句'];
  page.store.versions = [version(4, 'r2'), ...page.store.versions];
  page.store.current = 4;
  await act(() => window.dispatchEvent(new CustomEvent('knowgap:page-changed', { detail: { id: 'other' } })));
  await page.settle();
  assert.deepEqual(page.marked, [], '别的页面改了和这里无关');
  await act(() => window.dispatchEvent(new CustomEvent('knowgap:page-changed', { detail: { id: 'p1' } })));
  await page.settle();
  assert.deepEqual(page.marked, ['第二句改了']);
  assert.match(page.article(), /第二句改了/);
});

test('old versions are only previewed until chosen, and exports follow what is on screen', async (t) => {
  const page = await openReader(t);
  await act(() => dispatch(all(page.host, (node) => node.getAttribute('role') === 'menuitemradio')[2], 'click'));
  await page.settle();
  assert.match(page.text(), /正在看以前的版本：第 1 版/);
  assert.equal(page.store.current, 3);
  await page.click('Word');
  await page.click('回到现在的');
  await page.click('PDF');
  assert.deepEqual(page.calls, ['export docx 1', 'export pdf 3']);
  assert.doesNotMatch(page.text(), /正在看以前的版本/);
});

test('messages sent from the page name it', async (t) => {
  const page = await openReader(t);
  assert.equal(page.composer.inputId, 'page-chat-input');
  await act(() => page.composer.onSend('manual'));
  assert.equal(page.calls.length, 0, '没写字不发');
  page.chat.setDraftFor('c1', '再短一点');
  await act(() => page.composer.onSend('manual'));
  assert.deepEqual(page.calls, [['send', 'c1', '再短一点', false, null, '', 'p1']]);
  await page.click('改好了，看第二句。');
  await page.click('查看完整对话');
  assert.equal(page.calls.at(-1), 'conversation page c1');
});

test('a page whose chat is gone gets a new one before the first message', async (t) => {
  const alone = await openReader(t, { conversationId: null });
  assert.doesNotMatch(alone.text(), /改了 2 处/);
  alone.chat.setDraftFor('page:p1', '补一节');
  await act(() => alone.composer.onSend('manual'));
  await alone.settle();
  assert.deepEqual(alone.calls.slice(0, 2), ['conversation', 'load c-new']);
  assert.deepEqual(alone.calls.find(Array.isArray), ['send', 'c-new', '补一节', false, null, '', 'p1']);
  assert.equal(alone.chat.draftFor('page:p1'), '');
});

test('the line above the input says an edit is being written', async (t) => {
  const busy = await openReader(t, { stream: { phase: 'running' }, messages: [message({ id: 'r2', role: 'assistant', status: 'streaming', writingTool: 'edit_page' })] });
  assert.match(busy.text(), /正在改页面/);
});

test('unrelated older replies stay out, and a failed one can be retried', async (t) => {
  const failed = await openReader(t, { messages: [message({ id: 'r0', role: 'assistant', content: '以前的' })] });
  assert.doesNotMatch(failed.text(), /以前的/, '打开之前的无关回复不显示');
  failed.thread.messages = [message({ id: 'r3', role: 'assistant', status: 'failed', error: '模型没有响应' })];
  await failed.refresh();
  assert.match(failed.text(), /模型没有响应/);
  await failed.click('common.retry');
  assert.deepEqual(failed.calls, ['again c1']);
});

test('a page that no longer exists says so and can be closed', async (t) => {
  const { ApiError } = loader()('lib/api/errors');
  const gone = await openReader(t, { fail: new ApiError('not_found', 'x', 404) });
  assert.match(gone.text(), /这一页已经不在了/);
  await gone.click('关闭页面');
  assert.equal(gone.closed, 1);
});

// ---------------------------------------------------------------- 资料里的页面

test('the library lists pages without needing any file, filters them, and deletes only on a second click', async (t) => {
  const item = (id, title, subjectId) => ({ id, title, excerpt: `${title}开头`, subjectId, conversationId: null, createdAt: '', updatedAt: '' });
  let pages = [item('p1', '进程提纲', 'os'), item('p2', '周计划', null)];
  const removed = [];
  const load = loader({
    'lib/chat/pagesApi': { pagesApi: { list: async () => pages, remove: async (id) => { removed.push(id); pages = pages.filter((page) => page.id !== id); } } },
    'components/chat/Markdown': { Markdown: ({ text }) => h('p', null, text) },
    'components/pages/usePageExport': { usePageExport: () => ({ busy: false, exportPage: empty, paper: null }) },
    'components/materials/FolderNameInput': { FolderNameInput: empty },
    'lib/labels': { formatRelativeTime: () => '刚刚' },
  });
  const { PageLibrary } = load('components/pages/PageLibrary');
  const host = await mount(t, h(PageLibrary, { tabs: null, sidebarOpen: true, onOpenSidebar: empty, onNotify: empty,
    subjects: [{ id: 'os', name: '操作系统', color: 'red' }, { id: 'ds', name: '数据结构', color: 'blue' }] }));
  Object.assign(Object.getPrototypeOf(host), { contains: () => true, closest: () => null });
  const settle = () => act(() => new Promise((resolve) => setImmediate(resolve)));
  const cards = () => all(host, (node) => node.tagName === 'ARTICLE').map((node) => node.getAttribute('class') && node.textContent.slice(0, 3));
  const button = (text) => all(host, (node) => node.tagName === 'BUTTON' && node.textContent === text)[0];
  await settle();
  assert.deepEqual(cards(), ['进程提', '周计划']);
  assert.equal(button('数据结构'), undefined, '没有页面的空间不列出来');
  await act(() => dispatch(button('空间以外'), 'click'));
  assert.deepEqual(cards(), ['周计划']);
  await act(() => dispatch(button('全部'), 'click'));
  await act(() => input(all(host, (node) => node.tagName === 'INPUT')[0], '进程'));
  assert.deepEqual(cards(), ['进程提']);
  await act(() => dispatch(all(host, (node) => node.getAttribute('aria-haspopup') === 'menu')[0], 'click'));
  await act(() => dispatch(button('删除页面'), 'click'));
  assert.deepEqual(removed, []);
  await act(() => dispatch(button('materials.confirmDelete'), 'click'));
  await settle();
  assert.deepEqual(removed, ['p1']);
  pages = [];
  await act(() => window.dispatchEvent(new CustomEvent('knowgap:page-changed', { detail: { id: 'p2' } })));
  await settle();
  assert.match(host.textContent, /还没有页面/);
});

test('the printed copy is visible and light even though the on-screen copy is hidden', () => {
  const css = read('components/pages/PagePaper.module.css');
  const hidden = /\n(\.paper\S*) \{[^}]*opacity: 0;/.exec(css)[1];
  const print = css.slice(css.indexOf('@media print'));
  assert.ok(print.includes(`  ${hidden} {`), '打印规则的选择器要和隐藏规则一样重，不然印出来是白纸');
  assert.match(print, /opacity: 1;/);
  for (const file of ['components/pages/usePageExport.tsx', 'components/chat/CheatSheet.tsx']) {
    assert.match(read(file), /@page \{[^}]*background: #fff;/, '桌面端的页边会透出深色窗口的底色');
    assert.match(read(file), /html, body \{[^}]*color-scheme: light !important;/);
  }
});
