// 助理回复下面的来源：读过原文的优先，重复的合并，危险链接不出现。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const ts = require('typescript');
const { act, all, dispatch, mount } = require('./component-dom.cjs');

const root = path.resolve(__dirname, '../src/components/chat');
function load(name) {
  const module = { exports: {} };
  const file = path.join(root, name + '.tsx');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('module', 'exports', 'require', js)(module, module.exports, (id) => {
    if (id.endsWith('.css')) return { __esModule: true, default: {} };
    if (id === '@/lib/cx') return { cx: (...parts) => parts.filter(Boolean).join(' ') };
    if (id === '@/components/LanguageProvider') return { useI18n: () => ({ tx: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) }) };
    if (id.startsWith('./')) return load(id.slice(2));
    return require(id);
  });
  return module.exports;
}
const { WebSources, webSourcesOf } = load('WebSources');
const call = (name, output) => ({ id: name, name, arguments: '{}', ok: true, output: JSON.stringify(output) });
const search = (...urls) => call('web_search', { status: 'ok', query: 'q', results: urls.map((url, index) => ({ label: `网${index + 1}`, title: `标题${index + 1}`, url, snippet: '' })) });
const page = (url, extra = {}) => call('web_fetch', { url, title: '', text: '正文', ...extra });

test('pages that were actually read come first, once each, titled from the search when the page has none', () => {
  const calls = [search('https://a.cn/1', 'https://b.cn/2'), page('https://b.cn/2'), page('https://b.cn/2'), page('https://a.cn/1', { error: '读取失败', text: '' })];
  assert.deepEqual(webSourcesOf(calls), [{ url: 'https://b.cn/2', title: '标题2' }]);
  assert.deepEqual(webSourcesOf([page('https://c.cn/x')]), [{ url: 'https://c.cn/x', title: 'c.cn' }]);
});

test('without a page read, only the first search results are listed; unsafe links and broken output are dropped', () => {
  const urls = Array.from({ length: 8 }, (_, index) => `https://a.cn/${index}`);
  assert.equal(webSourcesOf([search('javascript:alert(1)', ...urls)]).length, 5);
  assert.deepEqual(webSourcesOf([{ id: 'x', name: 'web_fetch', arguments: '', ok: false, output: '只能打开 web_search 搜到的链接' }, page('javascript:alert(1)'), call('agenda_list', {})]), []);
});

test('the row stays folded until asked for, and is absent when nothing was looked up', async (t) => {
  const host = await mount(t, React.createElement('div', null,
    React.createElement(WebSources, { calls: [] }), React.createElement(WebSources, { calls: [search('https://a.cn/1')] })));
  const tags = (name) => all(host, (node) => node.tagName === name);
  assert.equal(tags('BUTTON').length, 1);
  assert.equal(tags('A').length, 0);
  await act(() => dispatch(tags('BUTTON')[0], 'click'));
  assert.equal(tags('A')[0].getAttribute('href'), 'https://a.cn/1');
  assert.equal(tags('A')[0].getAttribute('rel'), 'noreferrer noopener');
});
