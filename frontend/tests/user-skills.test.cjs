const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const { resolveI18n } = require('./i18n-support.cjs');

const src = path.join(__dirname, '../src');
function load(file, resolve, extra = '') {
  const source = fs.readFileSync(path.join(src, file), 'utf8') + extra;
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', outputText)(module, module.exports, resolve);
  return module.exports;
}

function loadApi(file, cache = new Map()) {
  if (!cache.has(file)) cache.set(file, load(file, (id) => {
    if (id.startsWith('@/')) return loadApi(`${id.slice(2)}.ts`, cache);
    if (id.startsWith('.')) return loadApi(path.posix.join(path.posix.dirname(file), `${id}.ts`), cache);
    return require(id);
  }));
  return cache.get(file);
}

const wireSkill = {
  id: 'skill/1', name: '验证栈', role: 'chat', trigger_keywords: '栈', description: '逐步验证。',
  content: '列出状态。', enabled: true, source: 'ai', created_at: '2026-11-28T02:00:00Z', updated_at: '2026-11-28T02:00:00Z',
};
const wireWrite = {
  id: 'v/1', skill_id: wireSkill.id, action: 'create', name: wireSkill.name, description: wireSkill.description,
  content: wireSkill.content, revoked: false,
};
const write = {
  id: wireWrite.id, skillId: wireSkill.id, action: 'create', name: wireSkill.name, description: wireSkill.description,
  content: wireSkill.content, revoked: false, extends: null,
};

test('chat API maps skill writes in done and history and sends a scoped undo request', async () => {
  const { chatApi } = loadApi('lib/chat/api.ts');
  const previousWindow = global.window;
  const previousFetch = global.fetch;
  const calls = [];
  global.window = { setTimeout, clearTimeout };
  global.fetch = async (url, { method, body } = {}) => {
    calls.push({ url, method, body });
    const message = { id: 'm1', role: 'assistant', status: 'complete', skill_writes: [wireWrite, null, { ...wireWrite, action: 'unknown' }] };
    if (method === 'POST' && url.endsWith('/messages')) {
      return new Response(`event: done\ndata: ${JSON.stringify({ message })}\n\n`);
    }
    if (url.endsWith('/undo')) return Response.json({ ...wireSkill, enabled: false });
    return Response.json({ id: 'c1', messages: [{ ...message, skill_writes: [{ ...wireWrite, revoked: true }] }] });
  };
  try {
    const events = [];
    await chatApi.sendMessage('c1', '谢谢', 'request-id', (event) => events.push(event), new AbortController().signal);
    assert.deepEqual(events.find((event) => event.type === 'done').message.skillWrites, [write]);
    assert.deepEqual(events.find((event) => event.type === 'done').message.usedSkills, []);
    const skill = await chatApi.undoCustomSkillWrite(write.skillId, 'm1', write.id);
    assert.equal(skill.enabled, false);
    assert.match(calls[1].url, /\/api\/skills\/skill%2F1\/undo$/);
    assert.equal(calls[1].method, 'POST');
    assert.deepEqual(JSON.parse(calls[1].body), { message_id: 'm1', write_id: 'v/1' });
    const conversation = await chatApi.getConversation('c1');
    assert.deepEqual(conversation.messages[0].skillWrites, [{ ...write, revoked: true }]);
  } finally {
    global.window = previousWindow;
    global.fetch = previousFetch;
  }
});

test('skill settings API maps source and version snapshots and restores the requested version', async () => {
  const { chatApi } = loadApi('lib/chat/api.ts');
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, ...options });
    if (url.endsWith('/versions')) return Response.json({ versions: [
      { id: 'v/1', action: 'create', created_at: wireSkill.created_at, snapshot: wireSkill },
    ] });
    if (url.endsWith('/restore')) return Response.json(wireSkill);
    return Response.json({ custom_skills: [wireSkill] });
  };
  try {
    const [skill] = await chatApi.listCustomSkills();
    assert.equal(skill.source, 'ai');
    assert.equal(skill.triggerKeywords, '栈');
    assert.deepEqual([skill.subjectId, skill.useCount, skill.lastUsedAt], [null, 0, null]);
    const [version] = await chatApi.listCustomSkillVersions(skill.id);
    assert.deepEqual(version.snapshot, {
      name: wireSkill.name, role: wireSkill.role, content: wireSkill.content, description: wireSkill.description,
      triggerKeywords: '栈', source: 'ai', enabled: true,
    });
    assert.equal(version.createdAt, wireSkill.created_at);
    assert.deepEqual(await chatApi.restoreCustomSkillVersion(skill.id, version.id), skill);
    assert.match(calls[2].url, /\/api\/skills\/skill%2F1\/versions\/v%2F1\/restore$/);
    assert.equal(calls[2].method, 'POST');
  } finally {
    global.fetch = previousFetch;
  }
});

test('skill ownership is sent explicitly, so a space skill can become general again', async () => {
  const { chatApi } = loadApi('lib/chat/api.ts');
  const previousFetch = global.fetch;
  const bodies = [];
  global.fetch = async (url, { body }) => {
    bodies.push(JSON.parse(body));
    return Response.json({ ...wireSkill, subject_id: 's1', use_count: 3, last_used_at: wireSkill.created_at });
  };
  try {
    const skill = await chatApi.updateCustomSkill('k1', { subjectId: null });
    await chatApi.updateCustomSkill('k1', { enabled: false });
    await chatApi.createCustomSkill({ name: '甲', role: 'chat', triggerKeywords: '', description: '', content: '乙', subjectId: 's1' });
    assert.deepEqual([skill.subjectId, skill.useCount, skill.lastUsedAt], ['s1', 3, wireSkill.created_at]);
    assert.deepEqual(bodies.slice(0, 2), [{ subject_id: null }, { enabled: false }]);
    assert.equal(bodies[2].subject_id, 's1');
    assert.ok(!('subjectId' in bodies[2]));
  } finally {
    global.fetch = previousFetch;
  }
});

function componentHarness(file, component, api, { lang = 'zh', state = [] } = {}) {
  let cursor = 0;
  const { translate, translatePhrase } = resolveI18n('@/lib/i18n');
  const exports = load(file, function resolve(id) {
    if (id === 'react') return {
      ...React,
      useEffect() {},
      useRef: (current) => ({ current }),
      useState(initial) {
        const slot = cursor++;
        if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial;
        return [state[slot], (next) => { state[slot] = typeof next === 'function' ? next(state[slot]) : next; }];
      },
    };
    if (id === 'react/jsx-runtime' || id === 'lucide-react') return require(id);
    if (id === '@/components/LanguageProvider') return { useI18n: () => ({
      lang, t: (key, vars) => translate(lang, key, vars), tx: (text, vars) => translatePhrase(lang, text, vars),
    }) };
    if (id === '@/lib/chat/api') return { chatApi: api };
    if (id === '@/lib/cx') return { cx: (...classes) => classes.filter(Boolean).join(' ') };
    if (id === '../SettingsControls') return load('components/settings/SettingsControls.tsx', resolve);
    if (id === './settingsIA') return load('components/settings/settingsIA.ts', resolve);
    if (id.endsWith('.module.css')) return { default: new Proxy({}, { get: (_, key) => key }) };
    return {};
  }, `\nexport { ${component} };`);
  return (props) => { cursor = 0; return exports[component](props); };
}

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, predicate);
      if (match) return match;
    }
  }
  if (!React.isValidElement(node)) return undefined;
  return predicate(node) ? node : findElement(node.props.children, predicate);
}

test('reply skill notice shares the memory disclosure and allows undo after viewing details', async () => {
  const calls = [];
  const render = componentHarness('components/chat/MessageList.tsx', 'SkillWriteNote', {
    undoCustomSkillWrite: async (...args) => calls.push(args),
  });
  const props = { messageId: 'm1', item: write };
  let note = render(props);
  assert.equal(note.props.label, '以后会这样做：验证栈');
  let disclosure = note.type(note.props);
  assert.doesNotMatch(renderToStaticMarkup(disclosure), /列出状态/);
  assert.match(renderToStaticMarkup(disclosure), />撤销</);  // 不用展开就能撤销
  findElement(disclosure, (node) => node.type === 'button' && node.props['aria-expanded'] === false).props.onClick();
  note = render(props);
  disclosure = note.type(note.props);
  assert.match(renderToStaticMarkup(disclosure), /memoryWriteList.*列出状态。/);
  findElement(disclosure, (node) => node.props.className === 'memoryWriteRevoke').props.onClick();
  await Promise.resolve();
  assert.deepEqual(calls, [[write.skillId, 'm1', write.id]]);
  note = render(props);
  disclosure = note.type(note.props);
  assert.match(renderToStaticMarkup(disclosure), /已撤销/);
  assert.equal(findElement(disclosure, (node) => node.props.className === 'memoryWriteRevoke'), undefined);
  const label = (item, lang) => renderToStaticMarkup(
    componentHarness('components/chat/MessageList.tsx', 'SkillWriteNote', {}, { lang })({ messageId: 'm1', item: { ...write, ...item } }).props.label);
  assert.equal(label({ action: 'patch' }), '以后改成这样做：验证栈');
  assert.equal(label({ action: 'disable' }), '以后不再这样做：验证栈');
  assert.equal(label({ extends: 'explain', name: '讲解', description: '先问再讲。' }), '以后会这样做：先问再讲');
  assert.equal(label({}, 'en'), 'From now on: 验证栈');
  assert.equal(label({ revoked: true }), '<del>以后会这样做：验证栈</del>');
});

test('a reply says which learned method it followed, and shows its current text with a switch', async () => {
  const note = componentHarness('components/chat/MessageList.tsx', 'UsedSkillsNote', {})({ skills: [{ id: 'k1', name: '先试后讲' }, { id: 'k2', name: '画图' }] });
  assert.equal(note.props.label, '按你的习惯：先试后讲、画图');
  const calls = [];
  const api = { updateCustomSkill: async (...args) => { calls.push(args); return { id: 'k1', content: '现在的步骤。', enabled: false }; } };
  const view = (skill) => componentHarness('components/chat/MessageList.tsx', 'UsedSkill', api, { state: [skill, null, false] });
  const render = view({ id: 'k1', content: '现在的步骤。', enabled: true });
  const item = render({ id: 'k1' });
  assert.match(renderToStaticMarkup(item), /现在的步骤。.*停用/);
  findElement(item, (node) => node.type === 'button').props.onClick();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['k1', { enabled: false }]]);
  assert.match(renderToStaticMarkup(render({ id: 'k1' })), /已停用/);
  assert.match(renderToStaticMarkup(view(null)({ id: 'k1' })), /已经删掉/);
});

test('late notices are asked for from a cursor and mapped to their reply', async () => {
  const { chatApi } = loadApi('lib/chat/api.ts');
  const previousFetch = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    return Response.json({ cursor: '2026-12-23T10:00:00+00:00', writes: urls.length === 1 ? [] : [
      { conversation_id: 'c1', message_id: 'm1', created_at: 'x', write: wireWrite }] });
  };
  try {
    const start = await chatApi.listSkillWrites(null);
    assert.deepEqual(start.writes, []);
    assert.deepEqual((await chatApi.listSkillWrites(start.cursor)).writes, [{ conversationId: 'c1', messageId: 'm1', write }]);
    assert.match(urls[0], /\/api\/skill-writes$/);
    assert.match(urls[1], /after=2026-12-23T10%3A00%3A00%2B00%3A00$/);
  } finally {
    global.fetch = previousFetch;
  }
});

const learned = (id, fields = {}) => ({
  id, name: `做法${id}`, role: 'chat', source: 'ai', enabled: true, description: `说明${id}`, content: `全文${id}`,
  subjectId: null, extends: null, ...fields,
});

test('the profile page lists learned methods in one closed group, those switched off last', () => {
  const html = (skills, lang) => renderToStaticMarkup(React.createElement(() =>
    componentHarness('components/settings/LearnedMethods.tsx', 'LearnedMethods', {}, { state: [skills], lang })({ subjects: [{ id: 's1', name: '高等数学' }] })));
  assert.equal(html([]), '');
  const out = html([learned('a', { enabled: false }), learned('b', { subjectId: 's1' }), learned('c', { extends: 'explain', name: '讲解' })]);
  assert.match(out, /^<details class="subgroup" data-settings-group="methods"><summary>AI 学会的做法 <span[^>]*>3</);
  assert.ok(out.indexOf('做法b') < out.indexOf('做法a') && out.indexOf('补充：讲解') < out.indexOf('做法a'));
  assert.match(out, /用在：学习空间“高等数学”/);
  assert.match(out, /用在：普通对话/);
  assert.doesNotMatch(out, /技能|<details[^>]* open/);
  const many = html(Array.from({ length: 23 }, (_, index) => learned(String(index))));
  assert.equal((many.match(/class="point"/g) || []).length, 10);
  assert.match(many, /显示更多（还有 13 个）/);
  assert.match(html([learned('a')], 'en'), /What the AI has learned.*Used in: regular chats.*Turn off.*Delete/);
});

test('a learned method can be switched off at once and deleted after a second click', async () => {
  const calls = [];
  const api = {
    updateCustomSkill: async (id, patch) => { calls.push([id, patch]); return learned(id, patch); },
    deleteCustomSkill: async (id) => { calls.push(['delete', id]); },
  };
  const previousWindow = global.window;
  global.window = { setTimeout: () => 1, clearTimeout() {} };
  try {
    const render = componentHarness('components/settings/LearnedMethods.tsx', 'LearnedMethods', api, { state: [[learned('a')]] });
    const press = async (label) => {
      findElement(render({ subjects: [] }), (node) => node.type === 'button' && node.props.children === label).props.onClick();
      await new Promise(setImmediate);
    };
    await press('停用');
    await press('启用');
    await press('删除');
    assert.equal(calls.length, 2);
    await press('确认删除');
    assert.deepEqual(calls, [['a', { enabled: false }], ['a', { enabled: true }], ['delete', 'a']]);
    assert.equal(render({ subjects: [] }), null);
  } finally {
    global.window = previousWindow;
  }
});

test('settings show source, enabled state and version history with a working restore control', async () => {
  const skill = { ...write, id: 'skill-1', role: 'chat', source: 'ai', enabled: true, triggerKeywords: '栈' };
  const previousSkill = { ...skill, content: '旧正文。', enabled: false };
  const versions = [
    { id: 'v2', action: 'patch', createdAt: wireSkill.created_at, snapshot: skill },
    { id: 'v1', action: 'create', createdAt: wireSkill.created_at, snapshot: previousSkill },
  ];
  const calls = [];
  const api = { restoreCustomSkillVersion: async (...args) => { calls.push(args); return previousSkill; } };
  const seed = () => [[skill], false, null, null, skill.id, versions];
  const render = componentHarness('components/settings/panes/SkillsPane.tsx', 'SkillsPane', api, { state: seed() });
  const pane = render();
  const html = renderToStaticMarkup(pane);
  assert.match(html, /AI 创建.*已启用/);
  assert.match(html, /还没有用过/);
  const owned = { ...skill, subjectId: 's1', useCount: 3, lastUsedAt: wireSkill.created_at };
  const ownedState = seed();
  ownedState[0] = [owned];
  ownedState[12] = [{ id: 's1', name: '高等数学' }];
  const ownedHtml = renderToStaticMarkup(componentHarness(
    'components/settings/panes/SkillsPane.tsx', 'SkillsPane', api, { state: ownedState })());
  assert.doesNotMatch(ownedHtml, /平行对话/);
  assert.match(ownedHtml, /只用于这个学习空间[^>]*>高等数学.*用过 3 次/);
  assert.match(html, /历史版本.*已停用.*旧正文。.*恢复此版本/);
  const restore = findElement(pane, (node) => node.type === 'button' && node.props.children === '恢复此版本');
  restore.props.onClick();
  await Promise.resolve();
  assert.deepEqual(calls, [[skill.id, 'v1']]);
  assert.match(renderToStaticMarkup(render()), /AI 创建.*已停用/);
  const renderEnglish = componentHarness('components/settings/panes/SkillsPane.tsx', 'SkillsPane', api, { lang: 'en', state: seed() });
  assert.match(renderToStaticMarkup(renderEnglish()), /Created by AI.*Enabled.*Version history.*Restore this version/);
});
