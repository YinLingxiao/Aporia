const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, input, mount } = require("./component-dom.cjs");
const { resolveI18n } = require("./i18n-support.cjs");

const h = React.createElement;
const noop = () => {};
const empty = () => null;
const stubs = new Proxy({}, { get: () => empty });
const css = { default: new Proxy({}, { get: (_, key) => key }) };
const { translate, translatePhrase } = resolveI18n("@/lib/i18n");
const stamp = "2026-07-06T12:00:00Z";
const spaces = [
  { id: "algebra", name: "线性代数" },
  { id: "probability", name: "概率论" },
  { id: "empty", name: "电路" },
].map((space) => ({
  ...space, mainConversationId: `main-${space.id}`, progress: { lastStudiedAt: null },
  createdAt: stamp, updatedAt: stamp,
}));
const summaries = [
  { id: "rank", subjectId: "algebra", title: "秩与零空间", kind: "thread", threadStatus: "open", executionStatus: "waiting" },
  { id: "vectors", subjectId: "algebra", title: "特征向量练习", kind: "thread", threadStatus: "resolved", executionStatus: "idle" },
  { id: "conditional", subjectId: "probability", title: "条件独立", kind: "thread", threadStatus: "resolved", executionStatus: "failed" },
  { id: "orphan", title: "孤立支线", kind: "thread", executionStatus: "waiting" },
  { id: "space-chat", subjectId: "algebra", title: "空间普通对话", kind: "chat" },
  { id: "chat-a", title: "线性回归复习", kind: "chat" },
  { id: "chat-b", title: "读书笔记", kind: "chat" },
].map((summary) => ({ ...summary, createdAt: stamp, updatedAt: stamp }));

function load(component, dependencies) {
  const source = fs.readFileSync(path.join(__dirname, "../src/components/chat", `${component}.tsx`), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const entry = { exports: {} };
  new Function("module", "exports", "require", code)(entry, entry.exports, (name) => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    if (name.endsWith(".css")) return css;
    if (["react", "react-dom", "react/jsx-runtime", "lucide-react"].includes(name)) return require(name);
    return resolveI18n(name) ?? stubs;
  });
  return entry.exports;
}

async function setup(t, { lang = "zh", narrow = false, rejectPanelWrite = false, strict = false } = {}) {
  const i18n = { lang, t: (key, vars) => translate(lang, key, vars), tx: (text, vars) => translatePhrase(lang, text, vars) };
  const chat = {
    conversations: summaries, subjects: spaces, memories: [], problems: [], streams: {},
    listLoading: false, draft: "", mode: null, setMode: noop, newChat: noop,
    loadConversation: t.mock.fn(async () => null), loadMemories: t.mock.fn(async () => []),
    openConversation: t.mock.fn(async () => null), loadSubjects: async () => spaces,
    messagesFor: () => ({ messages: [] }), streamFor: () => null, followNonceFor: () => 0,
    draftFor: () => "", modelKeyFor: () => null,
    quoteFor: () => "", setQuoteFor: noop, clearQuote: noop,
  };
  const dependencies = {
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useSkillWrites": { useSkillWrites: noop },
    "@/hooks/useChat": { useChat: () => chat },
    "@/hooks/useSchedules": { useSchedules: () => ({ items: [], refresh: noop, unread: false }) },
    "@/hooks/useUploads": { uploadQueue: { watch: () => noop } },
    "@/lib/api/ai-config": { getAIConfig: async () => ({ configured: true }) },
    "@/lib/config": { DATA_SOURCE: "api", API_BASE_URL: "http://knowgap.test" },
    "@/lib/cx": { cx: (...values) => values.filter(Boolean).join(" ") },
    "@/lib/chat/api": { chatApi: {
      onboardingStatus: async () => ({ status: "completed" }),
      listThreads: async (id) => summaries.filter((item) => item.kind === "thread" && item.subjectId === id),
      spaceUsage: async () => null,
    } },
    "@/lib/chat/spaceOutline": { whenOutlineReady: () => noop },
    "@/lib/spacePages": { spacePagesKey: (id) => `pages:${id}` },
    "../auth/useAuth": { useAuth: () => ({ status: "ready", user: { id: "learner", displayName: "Learner" } }) },
    "../onboarding/coach": {
      CHEATSHEET_OPENED_EVENT: "test:cheatsheet", GUIDES_RESET_EVENT: "test:reset", OPEN_SPACE_PANEL_EVENT: "test:panel",
      coachSeenKey: () => "test:coach", cheatsheetSeenKey: () => "test:cheatsheet-seen",
    },
    "../ui/Toaster": { Toaster: empty, useToasts: () => ({ toasts: [], push: noop, dismiss: noop }) },
    "./widgets/SpaceOutlineCard": { SpaceOutlineMaterialCount: React.createContext(0) },
    "./MessageList": { MessageList: ({ conversationId, conversationSubjectId }) =>
      h("output", { "data-conversation": conversationId, "data-space": conversationSubjectId }) },
    "../agenda/AgendaPage": { AgendaPage: () => h("section", { name: "agenda" }) },
    "./Composer": { COMPOSER_ID: "chat-input", Composer: empty, ComposerCovered: React.createContext(false) },
    "../pages/ResourceLibrary": { ResourceLibrary: ({ unassigned }) => h("section", { name: unassigned ? "materials" : "space-materials" }) },
    "./MemoryDrawer": { MemoryDrawer: ({ onClose }) =>
      h("button", { type: "button", onClick: onClose }, "Close test drawer") },
  };
  dependencies["./ConversationSidebar"] = load("ConversationSidebar", dependencies);
  dependencies["./SubjectPage"] = load("SubjectPage", dependencies);
  const { ChatApp } = load("ChatApp", dependencies);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  function BrowserSetup() {
    React.useLayoutEffect(() => {
      const media = Object.assign(new EventTarget(), { matches: narrow });
      window.matchMedia = () => media;
      window.setInterval = () => 0;
      window.clearInterval = noop;
      if (rejectPanelWrite) {
        const { setItem } = localStorage;
        localStorage.setItem = (key, value) => {
          if (key.startsWith("knowgap.space.panel.v1:")) throw new Error("Storage quota exceeded");
          setItem(key, value);
        };
        return () => { localStorage.setItem = setItem; };
      }
    }, []);
    return h(ChatApp);
  }
  const tree = await mount(t, strict ? h(React.StrictMode, null, h(BrowserSetup)) : h(BrowserSetup));
  const get = (name, value) => all(tree, (node) => node.getAttribute(name) === value)[0];
  const sidebar = get("aria-label", i18n.t("sidebar.label"));
  const visibleMode = () => all(sidebar, (node) => node.getAttribute("aria-selected") === "true")[0]?.getAttribute("data-mode");
  const byLabel = (label) => all(sidebar, (node) => node.getAttribute("aria-label") === label)[0];
  const spaceButton = (space) => all(sidebar, (node) => node.tagName === "BUTTON" && node.getAttribute("title") === space.name)[0];
  const switchMode = (mode) => click(get("data-mode", mode));
  const spaceToggle = (space) => buttons(spaceButton(space).parentNode).find((node) => node.getAttribute("aria-expanded") !== null);
  const entries = (space) => {
    const id = spaceToggle(space)?.getAttribute("aria-controls");
    return id ? buttons(get("id", id)) : [];
  };
  return { tree, chat, sidebar, get, byLabel, visibleMode, spaceButton, spaceToggle, switchMode, entries };
}

const buttons = (tree) => all(tree, (node) => node.tagName === "BUTTON");
const texts = (nodes) => nodes.map((node) => node.textContent);
const click = async (node) => {
  assert.ok(node, "button exists");
  await act(() => dispatch(node, "click"));
};
const calls = (mock) => mock.mock.calls.map((call) => call.arguments);
const [algebra, probability, emptySpace] = spaces;

test("learning space disclosures retain independent session state and list only their own threads", async (t) => {
  const app = await setup(t);
  await app.switchMode("learn");
  assert.equal(app.spaceToggle(algebra).getAttribute("aria-expanded"), "false");
  assert.ok(app.byLabel("有待处理支线"));
  assert.equal(all(app.sidebar, (node) => node.getAttribute("aria-label") === "有待处理支线").length, 1);
  await click(app.spaceToggle(algebra));
  assert.equal(app.spaceToggle(algebra).getAttribute("aria-expanded"), "true");
  assert.deepEqual(texts(app.entries(algebra)), ["支线 · 秩与零空间", "支线 · 特征向量练习"]);
  assert.equal(app.get("data-conversation", algebra.mainConversationId), undefined);
  await click(app.spaceToggle(probability));
  assert.deepEqual(texts(app.entries(probability)), ["支线 · 条件独立"]);
  // 没有支线的空间没有可展开的箭头
  assert.equal(app.spaceToggle(emptySpace), undefined);
  await click(app.spaceToggle(algebra));
  assert.equal(app.spaceToggle(algebra).getAttribute("aria-expanded"), "false");
  assert.equal(app.entries(algebra).length, 0);
  await app.switchMode("chat");
  await app.switchMode("learn");
  assert.equal(app.spaceToggle(algebra).getAttribute("aria-expanded"), "false");
  assert.equal(app.spaceToggle(probability).getAttribute("aria-expanded"), "true");
});

test("clicking a space name enters that subject and closes the narrow sidebar", async (t) => {
  const app = await setup(t, { narrow: true });
  const aside = app.sidebar.parentNode.parentNode;
  assert.equal(aside.getAttribute("aria-hidden"), "true");
  await click(app.get("aria-label", "展开侧栏"));
  await app.switchMode("learn");
  await click(app.spaceToggle(algebra));
  assert.equal(aside.getAttribute("aria-hidden"), null);
  await click(app.spaceButton(algebra));
  assert.equal(app.get("data-conversation", algebra.mainConversationId).getAttribute("data-space"), algebra.id);
  assert.equal(aside.getAttribute("aria-hidden"), "true");
  assert.deepEqual(calls(app.chat.openConversation), []);
});

for (const rejectPanelWrite of [false, true]) {
  test(`sidebar opens threads in their space from the home view, the same space and another space${rejectPanelWrite ? " when panel storage is full" : ""}`, async (t) => {
    const app = await setup(t, { rejectPanelWrite, strict: rejectPanelWrite });
    await app.switchMode("learn");
    await click(app.spaceToggle(algebra));
    await click(app.spaceToggle(probability));
    for (const [space, entry, thread] of [[algebra, 0, "rank"], [algebra, 1, "vectors"], [probability, 0, "conditional"]]) {
      app.chat.loadConversation.mock.resetCalls();
      await click(app.entries(space)[entry]);
      assert.equal(app.get("data-conversation", thread).getAttribute("data-space"), space.id);
      assert.ok(calls(app.chat.loadConversation).some(([id]) => id === thread));
      assert.deepEqual(calls(app.chat.openConversation), []);
      assert.equal(app.visibleMode(), "learn");
    }
    assert.equal(app.get("data-conversation", "vectors"), undefined);
  });
}

for (const [lang, toolLabels, sortLabel, removedMemoryLabels] of [
  ["zh", ["日程", "资料", "搜索"], "选择排序方式", ["记忆", "学习记忆"]],
  ["en", ["Agenda", "Materials", "Search"], "Choose sort order", ["Memories", "Learning memory"]],
]) {
  test(`the ${lang} entries are listed one per row and main UI omits the learning memory entry`, async (t) => {
    const app = await setup(t, { lang });
    for (const mode of ["chat", "learn"]) {
      await app.switchMode(mode);
      const top = app.get("class", "topArea");
      const listHeader = app.get("class", "listHeader");
      const navList = app.get("class", "navList");
      const tools = buttons(navList);
      assert.equal(navList.parentNode, top);
      // 全部学习空间只在「学习」里多出来，接在同一列末尾
      assert.deepEqual(texts(tools), mode === "learn" ? [...toolLabels, lang === "zh" ? "全部学习空间" : "All learning spaces"] : toolLabels);
      for (const label of toolLabels) {
        const matching = buttons(app.sidebar).filter((button) => button.textContent === label);
        assert.equal(matching.length, 1);
      }
      for (const label of removedMemoryLabels) {
        assert.equal(all(app.tree, (node) => node.tagName === "BUTTON" && node.getAttribute("aria-label") === label).length, 0);
      }
      assert.deepEqual(buttons(listHeader).map((button) => button.getAttribute("aria-label")), [sortLabel]);
      assert.equal(app.byLabel(lang === "zh" ? "工作台" : "Workspace"), undefined);

      await click(tools[0]);
      assert.ok(app.get("name", "agenda"));
      assert.equal(tools[0].getAttribute("aria-current"), "page");
      // 主区域是日程时，对话 / 学习都不该还亮着
      assert.equal(app.visibleMode(), undefined);

      await click(tools[1]);
      assert.ok(app.get("name", "materials"));
      assert.equal(tools[1].getAttribute("aria-current"), "page");
      assert.equal(app.visibleMode(), undefined);

      // 再点原来那一栏就回去
      await app.switchMode(mode);
      assert.equal(app.get("name", "materials"), undefined);
      assert.equal(app.visibleMode(), mode);
    }
  });
}

test("top search uses the current mode and Escape clears it and restores focus", async (t) => {
  const app = await setup(t);
  const trigger = buttons(app.sidebar).find((button) => button.textContent === "搜索");
  await click(trigger);
  const searchField = () => app.byLabel("搜索对话和学习空间");
  assert.equal(document.activeElement, searchField());
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  await act(() => input(searchField(), "线性"));
  const sidebarText = () => app.sidebar.textContent;
  assert.match(sidebarText(), /线性回归复习/);
  assert.doesNotMatch(sidebarText(), /读书笔记|线性代数/);
  await app.switchMode("learn");
  assert.match(sidebarText(), /线性代数/);
  assert.doesNotMatch(sidebarText(), /概率论|线性回归复习/);
  await act(() => dispatch(searchField(), "keydown", { key: "Escape" }));
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, trigger);
  assert.equal(searchField(), undefined);
  assert.match(sidebarText(), /概率论/);
});
