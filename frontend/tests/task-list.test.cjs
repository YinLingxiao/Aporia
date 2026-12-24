const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, mount } = require("./component-dom.cjs");
const { resolveI18n } = require("./i18n-support.cjs");

const h = React.createElement;
const src = path.join(__dirname, "../src");
const css = { __esModule: true, default: new Proxy({}, { get: (_, key) => key }) };

function load(file, resolve) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(src, file), "utf8"), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", outputText)(mod, mod.exports, resolve);
  return mod.exports;
}

const { TaskList } = load("components/chat/TaskList.tsx", (id) => {
  if (id === "@/lib/cx") return { cx: (...values) => values.filter(Boolean).join(" ") };
  if (id.endsWith(".css")) return css;
  return resolveI18n(id) ?? require(id);
});
const tasks = (...statuses) => ({
  intro: "我先查资料，再整理成提纲。",
  steps: statuses.map((status, index) => ({ title: `第 ${index + 1} 件事`, status })),
});
const rows = (tree) => all(tree, (node) => node.tagName === "LI");
const button = (tree) => all(tree, (node) => node.tagName === "BUTTON")[0];

test("steps tick off live and the list stays open when the reply ends", async (t) => {
  let set;
  function Host() {
    const [props, setProps] = React.useState({ tasks: tasks("in_progress", "pending"), live: true });
    set = setProps;
    return h(TaskList, props);
  }
  const tree = await mount(t, h(Host));
  assert.ok(tree.textContent.startsWith("我先查资料，再整理成提纲。"));
  assert.deepEqual(rows(tree).map((row) => row.getAttribute("data-status")), ["in_progress", "pending"]);
  assert.equal(rows(tree)[0].getAttribute("aria-current"), "step");
  assert.equal(button(tree), undefined);
  await act(() => set({ tasks: tasks("completed", "in_progress"), live: true }));
  assert.match(tree.textContent, /做完 1 \/ 2 步/);
  await act(() => set({ tasks: tasks("completed", "completed"), live: false }));
  assert.equal(rows(tree).length, 2);
  await act(() => dispatch(button(tree), "click"));
  assert.equal(rows(tree).length, 0);
  assert.match(tree.textContent, /2 步都做完了/);
});

test("an earlier reply shows one line, and a stopped one says where it stopped without a spinner", async (t) => {
  const tree = await mount(t, h(TaskList, { tasks: tasks("completed", "in_progress", "pending"), live: false }));
  assert.equal(tree.textContent, "做完 1 / 3 步");
  await act(() => dispatch(button(tree), "click"));
  assert.match(rows(tree)[1].textContent, /停在这里/);
  assert.equal(all(tree, (node) => node.getAttribute("class")?.split(" ").includes("spin")).length, 0);
  assert.equal(rows(tree)[1].getAttribute("aria-current"), null);
});

test("research steps belong to the reply, not to the learning plan", () => {
  const { mapPlan } = load("lib/chat/plan.ts", () => ({}));
  const plan = mapPlan({ version: 3, steps: [
    { id: "research-m1-0", title: "查默认值", status: "done" }, { id: "step-1", title: "学调度", status: "pending" },
  ] }, "c1");
  assert.deepEqual(plan.steps.map((step) => step.id), ["step-1"]);
});
