const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, mount } = require("./component-dom.cjs");
const { resolveI18n } = require("./i18n-support.cjs");

const src = path.join(__dirname, "../src");
const sheets = fs.readdirSync(src, { recursive: true }).filter((file) => file.endsWith(".css"))
  .map((file) => file.replaceAll("\\", "/"))
  .map((file) => [file, fs.readFileSync(path.join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")]);
const globals = sheets.find(([file]) => file === "app/globals.css")[1];
const keyframes = (css) => new Set([...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((match) => match[1]));
const splitTop = (value) => value.split(/,(?![^(]*\))/);
const animations = (css) => [...css.matchAll(/(?<![\w-])animation\s*:([^;}]*)[;}]/g)].flatMap((match) => splitTop(match[1]));

test("every animation refers to keyframes that exist, so none is silently skipped", () => {
  const shared = keyframes(globals);
  const missing = [];
  for (const [file, css] of sheets) {
    const own = keyframes(css);
    for (const value of animations(css)) {
      const [first] = value.trim().split(/\s+/);
      if (["none", "none!important", "inherit"].includes(first)) continue;
      const global = /^global\(([\w-]+)\)$/.exec(first);
      if (!(global ? shared.has(global[1]) : own.has(first))) missing.push(`${file}: ${value.trim()}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("short transitions and entrances take their duration from the shared tokens", () => {
  // 有自己编排的：边栏提问、任务弹窗、答题抖动、主题图标、首页收起
  const choreographed = /AsidePopover|TaskComposer|WorkingIndicator|ThemeToggle|globals/;
  const literal = [];
  for (const [file, css] of sheets.filter(([name]) => !choreographed.test(name))) {
    for (const match of css.matchAll(/(?<![\w-])(?:transition|animation)\s*:([^;}]*)[;}]/g)) {
      for (const value of splitTop(match[1])) {
        const time = /(?<![\w.#-])(\d+)ms\b/.exec(value);
        if (!time || /infinite|quiz-shake|allow-discrete|opacity 240ms/.test(value) || value.slice(0, time.index).includes("var(--t-")) continue;
        if (time[1] >= 110 && time[1] <= 280) literal.push(`${file}: ${value.trim()}`);
      }
    }
  }
  assert.deepEqual(literal, []);
});

function leavingHook() {
  const mod = { exports: {} };
  new Function("module", "exports", "require", ts.transpileModule(fs.readFileSync(path.join(src, "hooks/useLeaving.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText)(mod, mod.exports, (name) => (name === "@/lib/motion" ? resolveI18n(name) : require(name)));
  return mod.exports.useLeaving;
}

async function panel(t) {
  const useLeaving = leavingHook();
  let set;
  function Host() {
    const [text, setText] = React.useState("甲");
    set = (next) => act(() => setText(next));
    const { value, leaving } = useLeaving(text);
    return React.createElement("div", null, value && React.createElement("aside", { "data-leaving": leaving || undefined }, value));
  }
  const tree = await mount(t, React.createElement(Host));
  const shown = () => all(tree, (node) => node.tagName === "ASIDE").map((node) => [node.textContent, node.getAttribute("data-leaving")]);
  return { set, shown };
}
const wait = (ms) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

test("a closed panel keeps its last content for one short fade, and opening again cancels it", async (t) => {
  const { set, shown } = await panel(t);
  assert.deepEqual(shown(), [["甲", null]]);
  await set(null);
  assert.deepEqual(shown(), [["甲", "true"]]);
  await set("乙");
  assert.deepEqual(shown(), [["乙", null]]);
  await wait(220);
  assert.deepEqual(shown(), [["乙", null]]);
  await set(null);
  await wait(220);
  assert.deepEqual(shown(), []);
});

test("with reduced motion a closed panel is gone at once", async (t) => {
  const { set, shown } = await panel(t);
  document.documentElement.dataset = { motion: "reduced" };
  await set(null);
  assert.deepEqual(shown(), []);
});
