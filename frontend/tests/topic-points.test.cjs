// 设置 → 学习档案里点进一个空间：知识点再多也不会把页面拉长。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const { translatePhrase } = require('./i18n-support.cjs').resolveI18n('@/lib/i18n');

const css = { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
const src = (file) => path.join(__dirname, '../src', file);

function load(file, lang) {
  const js = ts.transpileModule(fs.readFileSync(src(file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', js)(mod, mod.exports, (name) => {
    if (name.endsWith('.css')) return css;
    if (name === '@/components/LanguageProvider') return { useI18n: () => ({ tx: (text, vars) => translatePhrase(lang, text, vars) }) };
    if (name === '@/lib/chat/memoryGroups') return load('lib/chat/memoryGroups.ts', lang);
    return require(name);
  });
  return mod.exports;
}

const said = (quote, source = 'message_quote') => ({ quote, source });
const memory = (id, kind, status, evidence = []) => ({ id, kind, status, topic: `点${id}`, summary: `说明${id}`, evidence });
const html = (memories, lang = 'zh') => renderToStaticMarkup(
  React.createElement(load('components/settings/TopicPoints.tsx', lang).TopicPoints, { memories }));

test('没学会的在前并展开，已掌握的收起只显示数量，一次最多列 10 个', () => {
  const mastered = Array.from({ length: 23 }, (_, i) => memory(`m${i}`, 'mastery', 'observed'));
  const out = html([...mastered, memory('a', 'misconception', 'needs_review')]);
  const groups = [...out.matchAll(/<details class="pointGroup"( open="")?><summary>(\S+) <span>(\d+)<\/span>/g)].map((m) => [m[2], m[3], Boolean(m[1])]);
  assert.deepEqual(groups, [['待巩固', '1', true], ['已掌握', '23', false]]);
  assert.equal((out.match(/class="point"/g) || []).length, 11);
  assert.match(out, /显示更多（还有 13 个）/);
});

test('只有一组时直接展开，不用再点一次', () => {
  assert.match(html([memory('a', 'mastery', 'observed')]), /<details class="pointGroup" open="">/);
});

test('有前后两次原话才对比；只有推断时说明是依据', () => {
  const both = html([memory('a', 'misconception', 'resolved', [said('栈是先进先出'), said('AI 的判断', 'inferred'), said('栈是后进先出')])]);
  assert.match(both, /以前：“栈是先进先出”/);
  assert.match(both, /最近：“栈是后进先出”/);
  const once = html([memory('a', 'mastery', 'observed', [said('后放的先拿')])]);
  assert.match(once, /原话依据：“后放的先拿”/);
  assert.doesNotMatch(once, /以前/);
  const inferred = html([memory('a', 'mastery', 'observed', [said('换算正确', 'inferred')])]);
  assert.match(inferred, /<p>依据：换算正确<\/p>/);
  assert.match(html([memory('a', 'misconception', 'resolved', [said('甲'), said('乙')])], 'en'), /Before: “甲”/);
});

test('误区只给主线 AI 看：空间面板、回复下方和首页都不再列出来', () => {
  const read = (file) => fs.readFileSync(src(file), 'utf8');
  assert.doesNotMatch(read('components/chat/SubjectPage.tsx'), /WeakPoints|mode: "weak"/);
  assert.doesNotMatch(read('components/chat/MessageList.tsx'), /weak_points/);
  assert.doesNotMatch(read('components/home/TodayPanel.tsx'), /reviewTarget|易错点/);
});
