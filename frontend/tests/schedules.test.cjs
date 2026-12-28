// 定时任务：时间怎么说、什么时候弹通知、未读什么时候消、侧栏列表、编辑窗口、聊天里的标注和卡片。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const { act, all, dispatch, input, mount } = require('./component-dom.cjs');
const { resolveI18n } = require('./i18n-support.cjs');

const h = React.createElement;
const src = path.resolve(__dirname, '../src');
const { translate, translatePhrase } = resolveI18n('@/lib/i18n');
const language = (lang) => ({ useI18n: () => ({ lang, t: (key, vars) => translate(lang, key, vars), tx: (text, vars) => translatePhrase(lang, text, vars) }) });
const zh = (text, vars) => translatePhrase('zh', text, vars);
const en = (text, vars) => translatePhrase('en', text, vars);

function loader(overrides = {}, lang = 'zh') {
  const cache = new Map();
  const given = { 'components/LanguageProvider': language(lang), 'lib/config': { API_BASE_URL: 'http://knowgap.test', DATA_SOURCE: 'api' }, ...overrides };
  const load = (name) => {
    if (given[name]) return given[name];
    const shared = resolveI18n(`@/${name}`);
    if (shared) return shared;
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

const NOW = new Date(2026, 11, 25, 7, 0);
const item = (extra = {}, run = null) => ({
  id: 's1', title: '早上看今天', task: '看看今天', repeat: 'daily', time: '08:00', date: null, weekdays: [],
  enabled: true, nextRunAt: '2026-12-26T08:00',
  lastRun: run && { id: 'r1', state: 'done', plannedAt: '2026-12-25T08:00', finishedAt: new Date().toISOString(), error: null, seen: false, excerpt: '今天有两件事', ...run },
  ...extra,
});
const buttons = (tree) => all(tree, (node) => node.tagName === 'BUTTON');
const named = (tree, text) => buttons(tree).find((node) => node.textContent === text || node.getAttribute('aria-label') === text);
const click = (node) => { assert.ok(node, '按钮在'); return act(async () => { dispatch(node, 'click'); }); };

test('times and states read like plain words in both languages', () => {
  const { scheduleWhen, scheduleStatus, lastRunNote } = loader()('lib/chat/schedules');
  const when = (extra, tx = zh, lang = 'zh') => scheduleWhen(item(extra), tx, lang, NOW);
  assert.equal(when({}), '每天 08:00');
  assert.equal(when({ repeat: 'weekly', weekdays: [1, 3] }), '每周一、三 08:00');
  assert.equal(when({ repeat: 'weekly', weekdays: [1, 2, 3, 4, 5, 6, 7] }), '每天 08:00');
  assert.equal(when({ repeat: 'once', date: '2026-12-26' }), '明天 08:00');
  assert.equal(when({ repeat: 'once', date: '2027-01-02' }), '1月2日 08:00');
  assert.equal(when({ repeat: 'weekly', weekdays: [1, 3] }, en, 'en'), 'Mon, Wed 08:00');

  const status = (extra, run) => scheduleStatus(item(extra, run), zh, 'zh', NOW);
  assert.deepEqual(status({}, { state: 'failed', error: '没有网' }), { text: '上次没跑成 · 每天 08:00', warn: true });
  assert.equal(status({}, { state: 'pending' }).text, '等着开始…');
  assert.equal(status({}, { state: 'pending', error: '没有网' }).text, '没连上，过会儿再试');
  assert.equal(status({ enabled: false, nextRunAt: null }, { state: 'failed' }).text, '已停 · 每天 08:00');
  assert.equal(status({ repeat: 'once', date: '2026-12-25', nextRunAt: null }, { state: 'done' }).text, '已结束 · 今天 08:00');

  const note = (run) => lastRunNote(item({}, run), zh, 'zh', NOW);
  assert.equal(note({ state: 'failed', error: '模型未配置' }), '今天 08:00 没跑成：模型未配置');
  assert.match(note({ state: 'missed' }), /错过了/);
  assert.equal(note({ state: 'done' }), null);
});

/** 装上 useSchedules，由测试决定服务端返回什么、窗口有没有焦点 */
async function watch(t, { open = false, focused = false, first = [], permission = 'granted' } = {}) {
  const state = { items: first, focused, open, seen: 0, activity: 0, opened: 0, shown: [] };
  const real = loader()('lib/chat/schedules');
  const api = { ...real, schedulesApi: { list: async () => state.items, seen: async () => { state.seen += 1; } } };
  const { useSchedules } = loader({ 'lib/chat/schedules': api })('hooks/useSchedules');
  class FakeNotification {
    static permission = permission;
    static requestPermission = async () => { state.asked = (state.asked ?? 0) + 1; return 'granted'; };
    constructor(title, options) { state.shown.push([title, options.body]); state.last = this; }
    close() {}
  }
  let latest;
  function Probe() {
    React.useState(() => {
      global.window.Notification = global.Notification = FakeNotification;
      document.hasFocus = () => state.focused;
      window.focus = () => {};
    });
    latest = useSchedules({
      enabled: true, open: state.open,
      onActivity: () => { state.activity += 1; }, onOpenAssistant: () => { state.opened += 1; },
    });
    return h('p', null, String(latest.unread));
  }
  const tree = await mount(t, h(Probe));
  t.after(() => { delete global.Notification; });
  const push = async (items) => { state.items = items; await act(async () => { await latest.refresh(); }); };
  return { state, tree, push, get items() { return latest.items; } };
}

test('a finished run notifies once, marks the tab and opens the assistant when clicked', async (t) => {
  const { state, tree, push } = await watch(t, { first: [item()] });
  assert.deepEqual(state.shown, []);
  await push([item({}, {})]);
  await push([item({}, {})]);
  assert.deepEqual(state.shown, [['早上看今天', '今天有两件事']]);
  assert.equal(state.activity, 1);
  assert.equal(tree.textContent, 'true');
  state.last.onclick();
  assert.equal(state.opened, 1);

  // 没跑成的、隔了很久才看到的只标未读
  await push([item({}, { id: 'r2', state: 'failed', error: '没有网' })]);
  await push([item({}, { id: 'r3', finishedAt: '2026-12-01T00:00:00Z' })]);
  assert.equal(state.shown.length, 1);
  assert.equal(tree.textContent, 'true');
  assert.equal(state.seen, 0);
});

test('looking at the assistant counts as seen and stays quiet', async (t) => {
  const { state, tree, push } = await watch(t, { open: true, focused: true, first: [item()] });
  await push([item({}, {})]);
  await act(async () => {});
  assert.deepEqual([state.shown.length, state.seen, tree.textContent], [0, 1, 'false']);
});

test('an open assistant in a window without focus still notifies', async (t) => {
  const { state, push } = await watch(t, { open: true, first: [item()] });
  await push([item({}, {})]);
  assert.deepEqual([state.shown.length, state.seen], [1, 0]);
});

test('the sidebar offers examples first, then the tasks with their actions', async (t) => {
  const { ScheduleList } = loader()('components/schedules/ScheduleList');
  const seen = [];
  const log = (name) => (value) => seen.push([name, value.title ?? value.id, value.enabled]);
  const props = { onOpen: log('open'), onExample: log('example'), onRun: log('run'), onToggle: log('toggle') };
  function Both() {
    return h('div', null,
      h('section', { id: 'none' }, h(ScheduleList, { ...props, items: [] })),
      h('section', { id: 'some' }, h(ScheduleList, { ...props, items: [
        item({}, {}), item({ id: 's2', title: '停着的', enabled: false, nextRunAt: null }),
        item({ id: 's3', title: '跑完的', repeat: 'once', date: '2026-12-01', nextRunAt: null }, { seen: true }),
      ] })));
  }
  const tree = await mount(t, h(Both));
  const part = (id) => all(tree, (node) => node.getAttribute('id') === id)[0];
  assert.equal(buttons(part('none')).length, 3);
  await click(buttons(part('none'))[0]);
  const some = part('some');
  assert.equal(all(some, (node) => node.getAttribute('aria-label') === '有新消息').length, 1);
  await click(named(some, '现在运行「早上看今天」'));
  await click(named(some, '停下「早上看今天」'));
  await click(named(some, '恢复「停着的」'));
  assert.equal(named(some, '现在运行「停着的」'), undefined);
  assert.ok(named(some, '现在运行「跑完的」'));
  assert.equal(named(some, '停下「跑完的」'), undefined);
  assert.deepEqual(seen, [['example', '早上看今天', undefined], ['run', '早上看今天', true], ['toggle', '早上看今天', true], ['toggle', '停着的', false]]);
});

async function editor(t, extra = {}) {
  const DatePicker = ({ value }) => h('output', null, value);
  const { ScheduleDialog, blankSchedule } = loader({ 'components/agenda/DatePicker': { DatePicker } })('components/schedules/ScheduleDialog');
  const state = { saved: [], closed: 0, deleted: 0 };
  const tree = await mount(t, h(ScheduleDialog, {
    item: null, initial: blankSchedule(NOW), onDelete: null,
    onClose: () => { state.closed += 1; }, onSave: async (fields) => { state.saved.push(fields); }, ...(typeof extra === 'function' ? extra(state) : extra),
  }));
  const write = (text) => act(async () => { input(all(tree, (node) => node.tagName === 'TEXTAREA')[0], text); });
  const blank = () => act(async () => { dispatch(all(tree, (node) => node.getAttribute('class') === 'backdrop')[0], 'mousedown'); });
  return { tree, state, write, blank };
}

test('a weekly task needs a day before it can be created', async (t) => {
  const { tree, state, write } = await editor(t);
  assert.equal(named(tree, '创建').disabled, true);
  await write('总结这一周');
  assert.equal(named(tree, '创建').disabled, false);
  await click(named(tree, '每周'));
  assert.equal(named(tree, '创建').disabled, true);
  await click(named(tree, '周日'));
  await click(named(tree, '周三'));
  await click(named(tree, '创建'));
  assert.deepEqual(state.saved, [{ title: '', task: '总结这一周', repeat: 'weekly', time: '08:00', date: '2026-12-26', weekdays: [3, 7] }]);
  assert.equal(state.closed, 1);
});

test('clicking outside closes an untouched editor but asks before dropping typed text', async (t) => {
  const { tree, state, write, blank } = await editor(t);
  await write('写了一半');
  await blank();
  assert.equal(state.closed, 0);
  assert.match(tree.textContent, /改动还没保存/);
  await click(named(tree, '不保存'));
  assert.deepEqual([state.closed, state.saved.length], [1, 0]);
});

test('an untouched editor closes at once, shows the last problem and confirms deletion', async (t) => {
  const { tree, state, blank } = await editor(t, (state) => ({
    item: item({}, { state: 'failed', error: '模型未配置' }), initial: item(), onDelete: async () => { state.deleted += 1; },
  }));
  assert.match(tree.textContent, /没跑成：模型未配置/);
  await blank();
  assert.equal(state.closed, 1);
  await click(named(tree, '删除'));
  assert.equal(state.deleted, 0);
  await click(named(tree, '删除'));
  assert.deepEqual([state.deleted, state.closed], [1, 2]);
});

test('a refused save keeps the editor open with the reason', async (t) => {
  const { ApiError } = loader()('lib/api/errors');
  const { tree, state, write } = await editor(t, { onSave: async () => { throw new ApiError('validation', '这个时间已经过了，换一个以后的时间。', 422); } });
  await write('看看');
  await click(named(tree, '创建'));
  assert.equal(state.closed, 0);
  assert.match(tree.textContent, /这个时间已经过了/);
});

test('the chat card says what was set up and stays silent about lookups', () => {
  const { ScheduleToolCard } = loader()('components/schedules/ScheduleToolCard');
  const card = (name, output, ok = true) => renderToStaticMarkup(h(ScheduleToolCard, { call: { id: 'c', name, arguments: '{}', output, ok } }));
  const brief = { schedule_id: 's1', title: '查报名', repeat: 'daily', time: '08:00', state: '开着' };
  assert.match(card('schedule_create', JSON.stringify({ created: brief })), /已建好定时任务[\s\S]*查报名[\s\S]*每天 08:00/);
  assert.match(card('schedule_update', JSON.stringify({ updated: { ...brief, state: '停着' } })), /定时任务已停下/);
  assert.match(card('schedule_create', '这个时间已经过了', false), /没能保存定时任务[\s\S]*这个时间已经过了/);
  assert.equal(card('schedule_list', '{}'), '');
});
