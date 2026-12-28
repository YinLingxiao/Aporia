const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const ts = require("typescript");
const { act, all, dispatch, mount } = require("./component-dom.cjs");
const { resolveI18n } = require("./i18n-support.cjs");

const h = React.createElement;
const noop = () => {};
const empty = () => null;
const stubs = new Proxy({}, { get: () => empty });
const css = { __esModule: true, default: new Proxy({}, { get: (_, key) => key }) };
const src = path.join(__dirname, "../src");
const root = "http://knowgap.test";

function load(file, resolve) {
  const source = fs.readFileSync(path.join(src, file), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", outputText)(mod, mod.exports, resolve);
  return mod.exports;
}

function loadApi(file = "lib/chat/api.ts", cache = new Map()) {
  if (!cache.has(file)) {
    cache.set(file, load(file, (id) => {
      const i18n = resolveI18n(id);
      if (i18n) return i18n;
      if (id === "@/lib/config") return { API_BASE_URL: root, DATA_SOURCE: "api" };
      if (id.startsWith("@/")) return loadApi(`${id.slice(2)}.ts`, cache);
      if (id.startsWith(".")) return loadApi(path.posix.join(path.posix.dirname(file), `${id}.ts`), cache);
      return require(id);
    }));
  }
  return cache.get(file);
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const wireSuggestion = {
  id: "kp:k1",
  subject_id: "subj-1",
  subject_name: "数据结构",
  topic: "循环队列判满",
  reasons: ["quiz_wrong", "repeated_misconception", "deadline_soon", "unknown_future_reason"],
  evidence: [
    { kind: "quote", text: "队空和队满都是 front==rear", created_at: "2026-12-21T10:00:00Z" },
    { kind: "quiz", text: "微测答错：循环队列判满", created_at: "2026-12-20T09:00:00Z" },
  ],
  minutes: 20,
  advice: "先补这个，周五前有任务",
  task_id: null,
};

const wireAssistant = {
  id: "asst-1",
  title: "助理",
  title_source: "user",
  subject_id: null,
  kind: "assistant",
  parent_id: null,
  thread_status: null,
  active_problem_id: null,
  legacy_session_id: null,
  message_count: 1,
  preview: "",
  model_key: "prov/default",
  generating: false,
  created_at: "2026-12-22T00:00:00Z",
  updated_at: "2026-12-22T00:00:00Z",
  messages: [
    {
      id: "m/1",
      conversation_id: "asst-1",
      seq: 2,
      role: "assistant",
      kind: "text",
      content: "建议先看下面这个知识点。",
      status: "complete",
      study_suggestions: [
        wireSuggestion,
        null,
        { id: "" },
        { id: "mem:m1", subject_id: null, subject_name: null, topic: "指针越界" },
      ],
      created_at: "2026-12-22T00:01:00Z",
    },
  ],
};

test("chatApi.getAssistant and scheduleStudySuggestion call contract endpoints and tolerate missing fields", async (t) => {
  const { chatApi } = loadApi();
  const prevWindow = global.window;
  global.window = { setTimeout, clearTimeout };
  t.after(() => { global.window = prevWindow; });

  const calls = [];
  t.mock.method(global, "fetch", async (url, options = {}) => {
    calls.push({ url, method: options.method ?? "GET", cache: options.cache, body: options.body });
    if (url.endsWith("/api/assistant")) return json(wireAssistant);
    if (url.includes("/study-suggestions/")) {
      return json([{ ...wireSuggestion, task_id: "task-99" }]);
    }
    if (url.endsWith("/messages")) {
      const done = {
        id: "m/2", conversation_id: "asst-1", seq: 4, role: "assistant", kind: "text",
        content: "done", status: "complete", study_suggestions: [wireSuggestion],
      };
      return new Response(`event: done\ndata: ${JSON.stringify({ message: done })}\n\n`);
    }
    return json({ id: "c1", messages: [{ id: "old", role: "assistant", content: "hi", status: "complete" }] });
  });

  const assistant = await chatApi.getAssistant();
  assert.equal(calls[0].url, `${root}/api/assistant`);
  assert.equal(calls[0].cache, "no-store");
  assert.equal(assistant.kind, "assistant");
  assert.equal(assistant.messages[0].studySuggestions.length, 2);
  assert.deepEqual(assistant.messages[0].studySuggestions[0], {
    id: "kp:k1",
    subjectId: "subj-1",
    subjectName: "数据结构",
    topic: "循环队列判满",
    reasons: ["quiz_wrong", "repeated_misconception", "deadline_soon"],
    evidence: [
      { kind: "quote", text: "队空和队满都是 front==rear", createdAt: "2026-12-21T10:00:00Z" },
      { kind: "quiz", text: "微测答错：循环队列判满", createdAt: "2026-12-20T09:00:00Z" },
    ],
    minutes: 20,
    advice: "先补这个，周五前有任务",
    taskId: null,
  });
  assert.deepEqual(assistant.messages[0].studySuggestions[1], {
    id: "mem:m1",
    subjectId: null,
    subjectName: null,
    topic: "指针越界",
    reasons: [],
    evidence: [],
    minutes: 0,
    advice: "",
    taskId: null,
  });

  const updated = await chatApi.scheduleStudySuggestion("asst-1", "m/1", "kp:k1", "2026-12-25");
  assert.equal(calls[1].method, "POST");
  assert.equal(
    calls[1].url,
    `${root}/api/conversations/asst-1/messages/m%2F1/study-suggestions/kp%3Ak1/schedule`,
  );
  assert.deepEqual(JSON.parse(calls[1].body), { scheduled_date: "2026-12-25" });
  assert.equal(updated[0].taskId, "task-99");

  const events = [];
  await chatApi.sendMessage("asst-1", "该学什么", "req-1", (ev) => events.push(ev), new AbortController().signal);
  assert.equal(events.find((e) => e.type === "done").message.studySuggestions[0].id, "kp:k1");

  const legacy = await chatApi.getConversation("c1");
  assert.deepEqual(legacy.messages[0].studySuggestions, []);
});

test("useChat keeps assistant out of conversations list while supporting activeConversation, model switch and restart restore", async (t) => {
  const states = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const slot = cursor++;
      if (!(slot in states)) states[slot] = typeof initial === "function" ? initial() : initial;
      return [states[slot], (next) => { states[slot] = typeof next === "function" ? next(states[slot]) : next; }];
    },
    useRef(initial) {
      const slot = cursor++;
      states[slot] ??= { current: initial };
      return states[slot];
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
  };
  const stored = new Map();
  const prevStorage = global.localStorage;
  global.localStorage = {
    getItem: (k) => stored.get(k) ?? null,
    setItem: (k, v) => stored.set(k, v),
    removeItem: (k) => stored.delete(k),
  };
  t.after(() => { global.localStorage = prevStorage; });

  const assistantObj = {
    id: "asst-1",
    title: "助理",
    titleSource: "user",
    subjectId: null,
    kind: "assistant",
    modelKey: "p/m1",
    updatedAt: "2026-12-22T01:00:00Z",
    messages: [{ id: "m1", seq: 2, role: "assistant", content: "ok", status: "complete", studySuggestions: [{ id: "kp:k1", taskId: null }] }],
  };
  const api = {
    getAssistant: async () => assistantObj,
    getConversation: async () => assistantObj,
    listConversations: async () => [{ id: "c-normal", kind: "chat", title: "普通", updatedAt: "2026-12-22T00:00:00Z", modelKey: null }],
    listMemories: async () => [],
    setConversationModel: async (_id, key) => ({ modelKey: key }),
    deleteConversation: async () => {},
  };
  const { useChat } = load("hooks/useChat.ts", (name) => {
    if (name === "react") return react;
    if (name === "@/components/LanguageProvider") return { useI18n: () => ({ lang: "zh", t: (k) => k }) };
    if (name === "@/lib/chat/api") return { chatApi: api };
    if (name === "@/lib/config") return { API_BASE_URL: root };
    if (name === "@/lib/api/errors") return { toApiError: (e) => e };
    if (name === "@/lib/chat/attachments") return { parseFileMarkers: (text) => ({ files: [], body: text }), withFreshFiles: (_text, _messages, send) => send };
    return {};
  });
  const render = () => { cursor = 0; return useChat(noop, "u1"); };

  await render().refreshList();
  await render().openAssistant();
  let chat = render();
  assert.deepEqual(chat.conversations.map((c) => c.id), ["c-normal"]);
  assert.equal(chat.activeId, "asst-1");
  assert.equal(chat.activeConversation.kind, "assistant");
  assert.equal(chat.modelKeyFor("asst-1"), "p/m1");
  assert.equal(stored.get(`u1:knowgap.chat.active.v1:${root}`), "asst-1");

  await chat.setConversationModel("asst-1", "p/m2");
  chat = render();
  assert.equal(chat.modelKeyFor("asst-1"), "p/m2");
  assert.equal(chat.assistantConversation.modelKey, "p/m2");
  assert.deepEqual(chat.conversations.map((c) => c.id), ["c-normal"]);

  chat.patchStudySuggestions("asst-1", "m1", [{ id: "kp:k1", taskId: "t-1" }]);
  assert.equal(render().messagesFor("asst-1").messages[0].studySuggestions[0].taskId, "t-1");

  await render().deleteConversation("c-normal");
  chat = render();
  assert.equal(chat.activeId, "asst-1");
  assert.equal(chat.activeConversation.kind, "assistant");

  // Simulate restart where only activeId was loaded via loadConversation
  await render().loadConversation("asst-1");
  chat = render();
  assert.equal(chat.conversations.length, 0);
  assert.equal(chat.activeConversation.id, "asst-1");
});

test("StudySuggestionsCard renders bilingual fields, handles unknown reasons, guards double-click, retries failures and respects unmount", async (t) => {
  let currentLang = "zh";
  const scheduledCalls = [];
  const baseItem = {
    id: "kp:k1",
    subjectId: "subj-1",
    subjectName: "数据结构",
    topic: "循环队列判满",
    reasons: ["quiz_wrong", "repeated_misconception", "deadline_soon", "mystery_reason"],
    evidence: [
      { kind: "quote", text: "队空和队满都是 front==rear", createdAt: "2026-12-21T10:00:00Z" },
      { kind: "quiz", text: "微测答错：循环队列判满", createdAt: "2026-12-20T09:00:00Z" },
    ],
    minutes: 20,
    advice: "先补这个，周五前有任务",
    taskId: null,
  };
  let nextImpl = async () => [{ ...baseItem, taskId: "task-1" }];
  const cardApi = {
    scheduleStudySuggestion: (...args) => {
      scheduledCalls.push(args);
      return nextImpl(...args);
    },
  };
  const apiErrors = loadApi("lib/api/errors.ts");
  const { StudySuggestionsCard } = load("components/chat/StudySuggestionsCard.tsx", (id) => {
    if (id === "@/components/LanguageProvider") {
      return { useI18n: () => ({
        lang: currentLang,
        t: (key, vars) => resolveI18n("@/lib/i18n").translate(currentLang, key, vars),
        tx: (text, vars) => resolveI18n("@/lib/i18n").translatePhrase(currentLang, text, vars),
      }) };
    }
    const i18n = resolveI18n(id);
    if (i18n) return i18n;
    if (id === "@/components/agenda/DatePicker") {
      return { DatePicker: ({ value, ariaLabel, disabled }) => h("button", { type: "button", "data-date": value, "aria-label": ariaLabel, disabled }, value) };
    }
    if (id === "@/lib/agenda/types") return loadApi("lib/agenda/types.ts");
    if (id === "@/lib/agenda/quickAdd") return loadApi("lib/agenda/quickAdd.ts");
    if (id === "@/lib/api/errors") return apiErrors;
    if (id === "@/lib/cx") return { cx: (...v) => v.filter(Boolean).join(" ") };
    if (id === "@/lib/chat/api") return { chatApi: cardApi };
    if (id.endsWith(".css")) return css;
    return require(id);
  });
  const expectedLocalToday = loadApi("lib/agenda/quickAdd.ts").formatYmd(new Date());

  const agendaEvents = [];
  const onAgenda = () => agendaEvents.push(true);
  const reviewed = [];
  const changed = [];

  const mountCard = async (props) => {
    const tree = await mount(t, h(StudySuggestionsCard, props));
    const win = window;
    win.addEventListener("knowgap:agenda-changed", onAgenda);
    t.after(() => win.removeEventListener("knowgap:agenda-changed", onAgenda));
    return tree;
  };

  // Chinese render + evidence + unknown reason filtered + local date default
  const tree = await mountCard({
    conversationId: "asst-1",
    messageId: "m1",
    suggestions: [baseItem],
    onReview: (item) => reviewed.push(item.id),
    onSuggestionsChange: (...args) => changed.push(args),
  });
  const html = tree.textContent;
  assert.match(html, /循环队列判满/);
  assert.match(html, /数据结构/);
  assert.match(html, /最近微测答错/);
  assert.match(html, /反复出现误区/);
  assert.match(html, /临近截止日/);
  assert.doesNotMatch(html, /mystery_reason/);
  assert.match(html, /约 20 分钟/);
  assert.match(html, /先补这个，周五前有任务/);
  assert.match(html, /查看依据（2）/);
  assert.match(html, /队空和队满都是 front==rear/);
  assert.equal(all(tree, (n) => n.getAttribute("data-date"))[0].getAttribute("data-date"), expectedLocalToday);

  // Review callback
  const reviewBtn = all(tree, (n) => n.tagName === "BUTTON" && n.textContent === "去复习")[0];
  await act(() => dispatch(reviewBtn, "click"));
  assert.deepEqual(reviewed, ["kp:k1"]);

  // Failure + retry enabled
  nextImpl = async () => { throw new Error("网络超时"); };
  const addBtn = () => all(tree, (n) => n.tagName === "BUTTON" && n.textContent === "加入日程")[0];
  await act(() => dispatch(addBtn(), "click"));
  assert.equal(all(tree, (n) => n.getAttribute("role") === "alert")[0].textContent, "网络超时");
  assert.equal(agendaEvents.length, 0);
  assert.ok(addBtn(), "button stays available for retry after failure");

  // Double-click guard while request is pending
  let resolvePending;
  nextImpl = () => new Promise((resolve) => { resolvePending = resolve; });
  const btn = addBtn();
  await act(() => {
    dispatch(btn, "click");
    dispatch(btn, "click");
  });
  assert.equal(scheduledCalls.length, 2, "rapid double click only added one request");
  await act(async () => {
    resolvePending([{ ...baseItem, taskId: "task-1" }]);
  });
  assert.equal(agendaEvents.length, 1);
  assert.equal(changed.length, 1);
  assert.match(tree.textContent, /已加入日程/);
  assert.equal(addBtn(), undefined);

  // English render + already-scheduled item + null subject shows General
  currentLang = "en";
  const enHtml = renderToStaticMarkup(h(StudySuggestionsCard, {
    conversationId: "asst-1",
    messageId: "m2",
    suggestions: [{ ...baseItem, subjectId: null, subjectName: null, taskId: "task-2" }],
    onReview: noop,
  }));
  assert.match(enHtml, /General/);
  assert.match(enHtml, /Missed a recent quiz/);
  assert.match(enHtml, /~20 min/);
  assert.match(enHtml, /Added to agenda/);
  assert.match(enHtml, /Review/);
  assert.doesNotMatch(enHtml, /data-date=/);

  // Streaming/disabled blocks clicks
  currentLang = "zh";
  const disabledTree = await mountCard({
    conversationId: "asst-1",
    messageId: "m3",
    suggestions: [baseItem],
    disabled: true,
  });
  const countBefore = scheduledCalls.length;
  await act(() => dispatch(all(disabledTree, (n) => n.tagName === "BUTTON" && n.textContent === "加入日程")[0], "click"));
  assert.equal(scheduledCalls.length, countBefore);

  // The conversation cache still learns the result when the card is gone
  let resolveUnmounted;
  nextImpl = () => new Promise((resolve) => { resolveUnmounted = resolve; });
  const lateChanges = [];
  let setShown;
  function ToggleWrapper() {
    const [shown, set] = React.useState(true);
    setShown = set;
    return shown
      ? h(StudySuggestionsCard, {
        conversationId: "asst-1",
        messageId: "m4",
        suggestions: [baseItem],
        onSuggestionsChange: (...args) => lateChanges.push(args),
      })
      : null;
  }
  const unmountWrap = await mount(t, h(ToggleWrapper));
  await act(() => dispatch(all(unmountWrap, (n) => n.tagName === "BUTTON" && n.textContent === "加入日程")[0], "click"));
  await act(() => setShown(false));
  await act(async () => { resolveUnmounted([{ ...baseItem, taskId: "late-task" }]); });
  assert.deepEqual(lateChanges.map((args) => args[2][0].taskId), ["late-task"]);

  // Two at once, answers out of order: neither goes back to "not scheduled"
  const second = { ...baseItem, id: "kp:k2", topic: "递归边界" };
  const resolvers = [];
  nextImpl = () => new Promise((resolve) => resolvers.push(resolve));
  const pair = await mountCard({ conversationId: "asst-1", messageId: "m5", suggestions: [baseItem, second] });
  const adds = () => all(pair, (n) => n.tagName === "BUTTON" && n.textContent === "加入日程");
  await act(() => { const [a, b] = adds(); dispatch(a, "click"); dispatch(b, "click"); });
  await act(async () => { resolvers[1]([{ ...baseItem, taskId: "t1" }, { ...second, taskId: "t2" }]); });
  await act(async () => { resolvers[0]([{ ...baseItem, taskId: "t1" }, { ...second, taskId: null }]); });
  assert.equal(adds().length, 0);

  // Errors follow the interface language
  currentLang = "en";
  nextImpl = async () => { throw new apiErrors.ApiError("network", "无法连接到后端服务"); };
  const enCard = await mountCard({ conversationId: "asst-1", messageId: "m6", suggestions: [baseItem] });
  await act(async () => { dispatch(all(enCard, (n) => n.tagName === "BUTTON" && n.textContent === "Add to agenda")[0], "click"); });
  const alert = all(enCard, (n) => n.getAttribute("role") === "alert")[0];
  assert.ok(alert);
  assert.doesNotMatch(alert.textContent, /[\u4e00-\u9fff]/);
  currentLang = "zh";
});

function loadIntro() {
  return load("components/chat/AssistantIntro.tsx", (id) => {
    if (id === "@/lib/cx") return { cx: (...v) => v.filter(Boolean).join(" ") };
    if (id.endsWith(".css")) return css;
    return resolveI18n(id) ?? require(id);
  }).AssistantIntro;
}

test("the assistant speaks first, offers replies only before the first message, and points newcomers to a space", async (t) => {
  const AssistantIntro = loadIntro();
  const render = (props) => renderToStaticMarkup(h(AssistantIntro, {
    name: "小林", noSpaces: false, fresh: true, disabled: false, onPick: noop, onCreateSpace: noop, ...props,
  }));
  const html = render();
  assert.match(html, /你好，小林。我是你的学习助理。/);
  assert.ok(html.indexOf("你好，小林") < html.indexOf("<button"));
  assert.equal((html.match(/<button/g) ?? []).length, 3);
  assert.doesNotMatch(render({ name: "学习者" }), /学习者/);

  const later = render({ fresh: false });
  assert.match(later, /你好，小林/);
  assert.doesNotMatch(later, /<button/);
  assert.doesNotMatch(render({ fresh: false, noSpaces: true }), /还没有学习空间/);

  let created = 0;
  const tree = await mount(t, h(AssistantIntro, {
    name: "小林", noSpaces: true, fresh: true, disabled: false, onPick: noop, onCreateSpace: () => { created += 1; },
  }));
  assert.match(tree.textContent, /你还没有学习空间/);
  const buttons = all(tree, (n) => n.tagName === "BUTTON");
  assert.equal(buttons.length, 1);
  await act(() => dispatch(buttons[0], "click"));
  assert.equal(created, 1);
});

test("bubble replies keep one bubble per paragraph and never split lists, headings, code or formulas", () => {
  const { Markdown } = load("components/chat/Markdown.tsx", (id) => {
    const i18n = resolveI18n(id);
    if (i18n) return i18n;
    if (id === "@/lib/cx") return { cx: (...v) => v.filter(Boolean).join(" ") };
    if (id.endsWith(".css")) return css;
    if (id.startsWith("@/lib/chat/")) return loadApi(`${id.slice(2)}.ts`);
    if (id === "./LearningWidget") return { LearningWidget: empty, WidgetLiveContext: React.createContext(false) };
    if (id === "./math") return load("components/chat/math.tsx", (name) => (
      name.endsWith(".css") ? css : name.startsWith("@/") ? loadApi(`${name.slice(2)}.ts`) : require(name)
    ));
    if (id.startsWith(".") || id.startsWith("@/")) return stubs;
    return require(id);
  });
  const split = (text) => renderToStaticMarkup(h(Markdown, { text, bubbles: true }))
    .split(/<div class="bubble">/).slice(1);
  assert.equal(split("先补判满。\n\n再做一道题。").length, 2);
  assert.equal(split("单独一句").length, 1);

  const list = split("明天这样排：\n\n1. 计组\n2. 数据结构\n\n早点休息。");
  assert.equal(list.length, 2);
  assert.match(list[0], /明天这样排[\s\S]*计组[\s\S]*数据结构/);
  assert.match(list[1], /早点休息/);

  const headed = split("## 今天\n\n先看这个。\n\n再看那个。");
  assert.equal(headed.length, 2);
  assert.match(headed[0], /今天[\s\S]*先看这个/);

  assert.equal(split("第一段\n\n---\n\n第二段").length, 2);
  assert.equal(split("---").length, 0);
  assert.match(split("前\n\n<b>原样 HTML</b>\n\n<div>整块</div>\n\n后").join("|"), /原样 HTML[\s\S]*整块[\s\S]*后/);
  assert.equal(split("看代码：\n\n```\na\n\nb\n```").length, 1);
  const card = renderToStaticMarkup(h(Markdown, { bubbles: true, text: "看卡片：\n\n```knowgap-widget\n{}\n```\n\n做完告诉我。" }));
  assert.match(card, /<div class="bubble"><p>看卡片：<\/p><\/div><div class="card">[\s\S]*?<\/div><div class="bubble"><p>做完告诉我。/);
  assert.equal(split("公式：\n\n$$\nx^2\n$$").length, 1);
  assert.doesNotMatch(renderToStaticMarkup(h(Markdown, { text: "一\n\n二" })), /class="bubble"/);
});

test("MessageList hides learning_overview/suggest_study JSON, shows checking progress while streaming and gates suggestion card on complete", async () => {
  const { MessageList } = load("components/chat/MessageList.tsx", (id) => {
    const i18n = resolveI18n(id);
    if (i18n) return i18n;
    if (id === "@/components/LanguageProvider") {
      return { useI18n: () => ({
        lang: "zh",
        t: (key, vars) => resolveI18n("@/lib/i18n").translate("zh", key, vars),
        tx: (text, vars) => resolveI18n("@/lib/i18n").translatePhrase("zh", text, vars),
      }) };
    }
    if (id === "@/lib/cx") return { cx: (...v) => v.filter(Boolean).join(" ") };
    if (id === "./AgendaToolCard") return { AGENDA_TOOLS: new Set(["agenda_add", "agenda_update", "agenda_list"]) };
    if (id === "./WebSearchCard") return { WEB_SEARCH_TOOL: "web_search" };
    if (id === "./ToolResultCards") return {
      CHEATSHEET_TOOL: "generate_cheatsheet",
      RUN_CODE_TOOL: "run_code",
      ToolResultWidget: empty,
      hasToolResultWidget: () => false,
      isToolResultWidgetType: () => false,
    };
    if (id === "@/hooks/usePacedBubbles") return loadApi("hooks/usePacedBubbles.ts");
    if (id === "./WorkingIndicator") return { WorkingIndicator: ({ label }) => h("span", { "data-working": "1" }, label) };
    if (id === "./StudySuggestionsCard") return { StudySuggestionsCard: ({ suggestions }) => h("div", { "data-suggestions": suggestions.length }) };
    if (id === "./Markdown") return { CopyButton: empty, Markdown: ({ text }) => h("p", null, text), toCitationOpenRequest: (x) => x };
    if (id === "@/lib/chat/attachments") return { parseFileMarkers: (text) => ({ files: [], body: text }), withFreshFiles: (_text, _messages, send) => send };
    if (id === "@/lib/chat/wakeEvents") return { isHiddenSystemMessage: () => false };
    if (id === "@/lib/chat/memoryWrites") return { withoutRevokedMemoryWrites: (_c, _m, items) => items ?? [], readMemoryWrites: () => [], storeMemoryWrites: noop, clearMemoryWrites: noop, rememberRevokedMemoryWrite: noop };
    if (id === "./widgets/memoryContext") return { MEMORY_CHANGED_EVENT: "m", MemoriesByIdContext: React.createContext({}) };
    if (id === "./widgets/widgetEvents") return { WidgetScopeContext: React.createContext("") };
    if (id === "@/lib/chat/messageNav") return { navTurns: () => [] };
    if (id === "@/lib/chat/pages") return load("lib/chat/pages.ts", require);
    if (id === "@/lib/chat/schedules") return loadApi("lib/chat/schedules.ts");
    if (id.endsWith(".css")) return css;
    if (["react", "react-dom", "react/jsx-runtime", "lucide-react"].includes(id)) return require(id);
    return stubs;
  });

  const baseProps = {
    conversationId: "asst-1",
    problems: {},
    memoriesById: {},
    conversationSubjectId: null,
    subjectNames: {},
    phase: "streaming",
    followNonce: 0,
    onRegenerate: noop,
    onStartExercise: noop,
    onOpenMemories: noop,
  };

  const streamingHtml = renderToStaticMarkup(h(MessageList, {
    ...baseProps,
    messages: [{
      id: "m1", conversationId: "asst-1", seq: 1, role: "assistant", kind: "text",
      content: "", status: "streaming", error: null, replyTo: null, problemId: null, attempt: null,
      memoryChanges: [], usedMemoryIds: [], suggestedProblemId: null, sources: [], truncated: false,
      toolCalls: [{ id: "tc1", name: "learning_overview", arguments: "{}", output: "", ok: true }],
      pendingApproval: null, preferencePrompt: null, nextActions: [], threadSummary: null,
      studySuggestions: [{ id: "kp:k1", subjectId: null, subjectName: null, topic: "t", reasons: [], evidence: [], minutes: 10, advice: "", taskId: null }],
      createdAt: "2026-12-22T00:00:00Z",
    }],
  }));
  assert.match(streamingHtml, /正在查看学情/);
  assert.doesNotMatch(streamingHtml, /data-suggestions=/);
  assert.doesNotMatch(streamingHtml, /learning_overview/);

  const doneHtml = renderToStaticMarkup(h(MessageList, {
    ...baseProps,
    phase: null,
    messages: [{
      id: "m1", conversationId: "asst-1", seq: 1, role: "assistant", kind: "text",
      content: "建议如下", status: "complete", error: null, replyTo: null, problemId: null, attempt: null,
      memoryChanges: [], usedMemoryIds: [], suggestedProblemId: null, sources: [], truncated: false,
      toolCalls: [
        { id: "tc1", name: "learning_overview", arguments: "{}", output: "{\"secret_raw_json\":1}", ok: true },
        { id: "tc2", name: "suggest_study", arguments: "{\"items\":[]}", output: "{\"ok\":true}", ok: true },
      ],
      pendingApproval: null, preferencePrompt: null, nextActions: [], threadSummary: null,
      studySuggestions: [{ id: "kp:k1", subjectId: null, subjectName: null, topic: "t", reasons: [], evidence: [], minutes: 10, advice: "", taskId: null }],
      createdAt: "2026-12-22T00:00:00Z",
    }],
  }));
  assert.match(doneHtml, /data-suggestions="1"/);
  assert.doesNotMatch(doneHtml, /secret_raw_json/);
  assert.doesNotMatch(doneHtml, /toolChecklist/);

  // Bubble layout: copy/pin/regenerate beside the bubble; nothing that only works inside a space
  const reply = (id, seq, createdAt) => ({
    id, conversationId: "asst-1", seq, role: "assistant", kind: "text", content: "好", status: "complete", error: null,
    replyTo: null, problemId: null, attempt: null, memoryChanges: [], usedMemoryIds: [], suggestedProblemId: null,
    sources: [], truncated: false, toolCalls: [], pendingApproval: null, preferencePrompt: null, nextActions: [],
    threadSummary: null, studySuggestions: [], createdAt,
  });
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const bubbled = renderToStaticMarkup(h(MessageList, {
    ...baseProps, phase: null, bubbles: true,
    messages: [reply("a", 1, "2025-03-04T04:00:00Z"), reply("b", 2, ago(200)), reply("c", 3, ago(190)), { ...reply("u", 4, ago(1)), role: "user" }, { ...reply("d", 5, ago(1)), replyTo: "u" }],
  }));
  assert.equal((bubbled.match(/class="timeMark"/g) ?? []).length, 3);
  assert.match(bubbled, /2025年3月4日/);
  assert.equal((bubbled.match(/class="bubbleIcons bubbleActions"/g) ?? []).length, 4);
  assert.equal((bubbled.match(/aria-label="重新生成"/g) ?? []).length, 1);
  assert.doesNotMatch(bubbled, /tokens|存入空间笔记|class="actionGroup"/);
  assert.doesNotMatch(doneHtml, /timeMark|bubbleActions/);
  // The assistant talks like a person: no thinking trace, only typing dots until the first bubble is ready
  const thinking = (bubbles) => renderToStaticMarkup(h(MessageList, {
    ...baseProps, bubbles, messages: [{ ...reply("r", 1, ago(1)), content: "", reasoning: "先看学情", status: "streaming" }],
  }));
  assert.match(thinking(true), /class="typing"/);
  assert.doesNotMatch(thinking(false), /class="typing"/);
  // Long text is already split into bubbles, so only what the learner pastes folds
  const long = "很长".repeat(400);
  const folds = (role) => /aria-expanded/.test(renderToStaticMarkup(h(MessageList, {
    ...baseProps, phase: null, bubbles: true, messages: [{ ...reply("x", 1, ago(1)), role, content: long }],
  })));
  assert.equal(folds("assistant"), false);
  assert.equal(folds("user"), true);
});

test("ChatApp offers Assistant as the third mode, restores assistant view, sends starters, hides mode picker and handles review actions", async (t) => {
  const viewKey = `learner:knowgap.chat.view.v1:${root}`;
  const i18n = {
    lang: "zh",
    t: (key, vars) => resolveI18n("@/lib/i18n").translate("zh", key, vars),
    tx: (text, vars) => resolveI18n("@/lib/i18n").translatePhrase("zh", text, vars),
  };
  const spaces = [{ id: "subj-1", name: "数据结构", mainConversationId: "main-1", progress: { lastStudiedAt: null }, createdAt: "2026-12-22T00:00:00Z", updatedAt: "2026-12-22T00:00:00Z" }];
  const sentTo = [];
  const drafts = new Map();
  const openedConversations = [];
  let newChatCalls = 0;
  let capturedOnReview = null;
  let assistantLoaded = 0;
  let sendOk = true;

  const dependencies = {
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useSkillWrites": { useSkillWrites: noop },
    "@/hooks/useSchedules": { useSchedules: () => ({ items: [], refresh: noop, unread: false }) },
    "@/hooks/useChat": {
      useChat: () => {
        const [assistantConversation, setAssistant] = React.useState(null);
        const [activeId, setActiveId] = React.useState(null);
        const [messages, setMessages] = React.useState([]);
        return {
          conversations: [],
          assistantConversation,
          subjects: spaces,
          memories: [],
          problems: [],
          streams: {},
          listLoading: false,
          activeId,
          activeConversation: activeId && assistantConversation?.id === activeId ? assistantConversation : null,
          activeThread: activeId ? { messages, loading: false, error: null } : null,
          draft: drafts.get(activeId ?? "new") ?? "",
          draftKey: activeId ?? "new",
          mode: null,
          setMode: noop,
          setDraft: (v) => drafts.set(activeId ?? "new", v),
          draftFor: (id) => drafts.get(id) ?? "",
          setDraftFor: (id, v) => drafts.set(id, v),
          quoteFor: () => "",
          setQuoteFor: noop,
          clearQuote: noop,
          newChat: () => { newChatCalls += 1; setActiveId(null); },
          loadConversation: async () => null,
          openConversation: async (id) => { openedConversations.push(id); setActiveId(id); },
          openAssistant: async () => {
            assistantLoaded += 1;
            const conv = { id: "asst-1", title: "助理", kind: "assistant", modelKey: null };
            setAssistant(conv);
            setActiveId("asst-1");
            return conv;
          },
          patchStudySuggestions: noop,
          sendTo: async (id, text) => {
            sentTo.push({ id, text });
            if (!sendOk) return false;
            if (id === "asst-1") {
              setMessages([{ id: "m1", role: "assistant", content: "ok", status: "complete", studySuggestions: [] }]);
            }
            return true;
          },
          loadMemories: async () => [],
          loadSubjects: async () => spaces,
          messagesFor: (id) => (id === "asst-1" ? { messages, loading: false, error: null } : { messages: [] }),
          streamFor: () => null,
          followNonceFor: () => 0,
          modelKeyFor: () => null,
          setConversationModel: async () => true,
        };
      },
    },
    "@/hooks/useUploads": { uploadQueue: { watch: () => noop } },
    "@/lib/api/ai-config": { getAIConfig: async () => ({ configured: true }) },
    "@/lib/config": { DATA_SOURCE: "api", API_BASE_URL: root },
    "@/lib/cx": { cx: (...values) => values.filter(Boolean).join(" ") },
    "@/lib/chat/api": { chatApi: { onboardingStatus: async () => ({ status: "completed" }) } },
    "@/lib/chat/spaceOutline": { whenOutlineReady: () => noop },
    "@/lib/spacePages": { spacePagesKey: (id) => `pages:${id}` },
    "../auth/useAuth": { useAuth: () => ({ status: "ready", user: { id: "learner", displayName: "Learner" } }) },
    "../onboarding/coach": {
      CHEATSHEET_OPENED_EVENT: "test:cheatsheet", GUIDES_RESET_EVENT: "test:reset", OPEN_SPACE_PANEL_EVENT: "test:panel",
      coachSeenKey: () => "test:coach", cheatsheetSeenKey: () => "test:cheatsheet-seen",
    },
    "../ui/Toaster": { Toaster: empty, useToasts: () => ({ toasts: [], push: noop, dismiss: noop }) },
    "./widgets/SpaceOutlineCard": { SpaceOutlineMaterialCount: React.createContext(0) },
    "./Composer": {
      COMPOSER_ID: "chat-input",
      ComposerCovered: React.createContext(false),
      Composer: ({ onModeChange, generalChat, compact }) =>
        h("div", { "data-composer": "1", "data-compact": compact ? "1" : "0", "data-has-mode": onModeChange ? "1" : "0", "data-general": generalChat ? "1" : "0" }),
    },
    "./AssistantIntro": { AssistantIntro: loadIntro() },
    "./MessageList": {
      MessageList: ({ conversationId, onReviewSuggestion, topSlot, bubbles }) => {
        capturedOnReview = onReviewSuggestion;
        return h("output", { "data-messages-for": conversationId, "data-bubbles": bubbles ? "1" : "0" }, topSlot);
      },
    },
    "../pages/ResourceLibrary": { ResourceLibrary: ({ onBack }) => h("button", { "data-page-back": "1", onClick: onBack }) },
    "./SubjectPage": { SubjectPage: ({ subject }) => h("section", { "data-subject": subject.id }) },
  };
  dependencies["./ConversationSidebar"] = load("components/chat/ConversationSidebar.tsx", (id) => {
    if (Object.hasOwn(dependencies, id)) return dependencies[id];
    if (id.endsWith(".css")) return css;
    if (["react", "react-dom", "react/jsx-runtime", "lucide-react"].includes(id)) return require(id);
    return resolveI18n(id) ?? stubs;
  });
  const { ChatApp } = load("components/chat/ChatApp.tsx", (id) => {
    if (Object.hasOwn(dependencies, id)) return dependencies[id];
    if (id.endsWith(".css")) return css;
    if (["react", "react-dom", "react/jsx-runtime", "lucide-react"].includes(id)) return require(id);
    return resolveI18n(id) ?? stubs;
  });

  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  function BrowserSetup() {
    React.useLayoutEffect(() => {
      window.setInterval = () => 0;
      window.clearInterval = noop;
      document.getElementById = () => null;
      localStorage.setItem(viewKey, JSON.stringify({ type: "assistant" }));
    }, []);
    return h(ChatApp);
  }
  const tree = await mount(t, h(BrowserSetup));
  const sidebar = all(tree, (n) => n.getAttribute("aria-label") === "侧栏")[0];
  const tab = (mode) => all(sidebar, (n) => n.getAttribute("data-mode") === mode)[0];
  const click = (node) => act(() => dispatch(node, "click"));
  const selected = () => all(sidebar, (n) => n.getAttribute("role") === "tab" && n.getAttribute("aria-selected") === "true").map((n) => n.getAttribute("data-mode"));
  const inAssistant = () => all(tree, (n) => n.getAttribute("data-compact") === "1").length === 1;
  const sideButton = (label) => all(sidebar, (n) => n.tagName === "BUTTON" && n.textContent === label)[0];

  // Restored into assistant view automatically
  assert.ok(assistantLoaded >= 1);
  assert.deepEqual(selected(), ["assistant"]);
  assert.ok(inAssistant());
  assert.deepEqual(all(sidebar, (n) => n.getAttribute("role") === "tab").map((n) => n.textContent), ["对话", "学习", "助理"]);

  // One long conversation: nothing to list, search or create here
  const listed = () => all(sidebar, (n) => n.getAttribute("title") === "数据结构").length > 0;
  for (const label of ["新对话", "新建学习空间", "搜索"]) assert.equal(sideButton(label), undefined);
  assert.equal(listed(), false);
  assert.ok(sideButton("日程"));

  await click(tab("learn"));
  assert.deepEqual(selected(), ["learn"]);
  assert.ok(listed());
  assert.ok(sideButton("搜索"));
  assert.ok(sideButton("新建学习空间"));
  await click(tab("assistant"));
  assert.deepEqual(selected(), ["assistant"]);
  assert.ok(inAssistant());

  // Clicking the open tab again does not reload it
  const loads = assistantLoaded;
  await click(tab("assistant"));
  assert.equal(assistantLoaded, loads);

  // On the agenda no mode is lit, and clicking the assistant tab is the way back
  await click(all(sidebar, (n) => n.tagName === "BUTTON" && n.textContent === "日程")[0]);
  assert.deepEqual(selected(), []);
  assert.equal(inAssistant(), false);
  await click(tab("assistant"));
  assert.ok(inAssistant());

  // Mode picker hidden in assistant view
  const composer = all(tree, (n) => n.getAttribute("data-composer") === "1")[0];
  assert.equal(composer.getAttribute("data-has-mode"), "0");
  assert.equal(composer.getAttribute("data-general"), "1");
  assert.equal(composer.getAttribute("data-compact"), "1");

  const materialsLabel = i18n.t("sidebar.workspaceMaterials");
  // Coming back from another page returns to the assistant, never to it dressed as a normal chat
  await act(() => dispatch(all(sidebar, (n) => n.tagName === "BUTTON" && n.textContent === materialsLabel)[0], "click"));
  assert.equal(inAssistant(), false);
  await act(() => dispatch(all(tree, (n) => n.getAttribute("data-page-back") === "1")[0], "click"));
  assert.ok(inAssistant());
  assert.deepEqual(selected(), ["assistant"]);
  assert.equal(all(tree, (n) => n.getAttribute("data-composer") === "1")[0].getAttribute("data-has-mode"), "0");
  assert.deepEqual(JSON.parse(localStorage.getItem(viewKey)), { type: "assistant" });

  // No rename/delete/move actions in assistant header
  const header = all(tree, (n) => n.tagName === "HEADER" && n.getAttribute("class") === "topbar assistantTopbar")[0];
  assert.equal(header.textContent, "助理");
  assert.doesNotMatch(header.textContent, /删除|重命名|移动/);

  // 3 starters rendered and clicking one sends directly
  assert.ok(all(tree, (n) => n.getAttribute("data-bubbles") === "1")[0]);
  const starters = all(tree, (n) => n.getAttribute("class") === "option");
  assert.equal(starters.length, 3);
  // A failed starter stays in the input so "retry" has something to send
  sendOk = false;
  await act(async () => { dispatch(starters[1], "click"); });
  assert.equal(drafts.get("asst-1"), "我有哪些还没解决的薄弱点？");
  sendOk = true;
  sentTo.length = 0;
  await act(() => dispatch(starters[0], "click"));
  assert.deepEqual(sentTo[0], { id: "asst-1", text: "这周我该先学什么？" });
  assert.ok(capturedOnReview);

  // Review with existing space opens space & sends prompt
  await act(async () => {
    capturedOnReview({ id: "kp:k1", subjectId: "subj-1", subjectName: "数据结构", topic: "循环队列判满" });
  });
  assert.deepEqual(openedConversations, ["main-1"]);
  assert.deepEqual(sentTo[1], { id: "main-1", text: "我想复习「循环队列判满」，先出一道小题看看我卡在哪" });
  assert.ok(all(tree, (n) => n.getAttribute("data-subject") === "subj-1")[0]);
  assert.deepEqual(selected(), ["learn"]);

  // Review with deleted/missing space opens new chat with draft filled and does NOT auto-send
  const sentCount = sentTo.length;
  await act(async () => {
    capturedOnReview({ id: "mem:m1", subjectId: "deleted-space", subjectName: null, topic: "指针越界" });
  });
  assert.equal(newChatCalls, 1);
  assert.equal(sentTo.length, sentCount);
  assert.equal(drafts.get("new"), "我想复习「指针越界」，先出一道小题看看我卡在哪");
  await new Promise((resolve) => setTimeout(resolve, 10));
});
