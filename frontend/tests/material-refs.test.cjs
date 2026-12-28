// 引用资料库里的资料：@ 菜单、“+”菜单、拖放和「就这份资料提问」都变成同一种附件卡片。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, input, mount } = require("./component-dom.cjs");

const src = path.resolve(__dirname, "../src");
const h = React.createElement;

function makeLoader(overrides) {
  const modules = new Map();
  const load = (file) => {
    if (modules.has(file)) return modules.get(file).exports;
    const entry = { exports: {} };
    modules.set(file, entry);
    const code = ts.transpileModule(fs.readFileSync(path.join(src, file), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    new Function("module", "exports", "require", code)(entry, entry.exports, (specifier) => {
      if (specifier.endsWith(".css")) return { default: new Proxy({}, { get: (_t, key) => String(key) }) };
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return require(specifier);
      const resolved = specifier.startsWith("@/") ? specifier.slice(2)
        : path.posix.join(path.posix.dirname(file), specifier);
      if (resolved in overrides) return overrides[resolved];
      const found = [".ts", ".tsx", "/index.ts", "/index.tsx"].map((ext) => resolved + ext)
        .find((item) => fs.existsSync(path.join(src, item)));
      if (!found) throw new Error(`Cannot load ${specifier} from ${file}`);
      return load(found);
    });
    return entry.exports;
  };
  return load;
}

const material = (id, title, subjectId = null, createdAt = "2026-01-01") => ({
  id, title, kind: "pdf", pageCount: 12, chunkCount: 1, createdAt, sizeBytes: 3, subjectId, folderId: null,
});
const LIBRARY = [
  material("g1", "通用讲义.pdf"),
  material("o1", "第三章 进程.pptx", "os", "2026-03-01"),
  material("m1", "第三章 栈.pdf", "ds", "2026-02-01"),
  material("m2", "第三章 队列.pdf", "ds", "2026-02-02"),
];

const empty = () => null;
const tx = (text, vars) => Object.entries(vars ?? {}).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);

async function setup(t, props = {}, { materials = LIBRARY, initial = "", list, uploads, covered = false } = {}) {
  const state = { draft: initial, uploads: 0, conversations: 0 };
  const load = makeLoader({
    "components/LanguageProvider": { useI18n: () => ({ t: (key) => key, tx, lang: "zh" }) },
    "components/chat/ModelPicker": { ModelPicker: empty },
    "components/chat/ModePicker": { ModePicker: empty },
    "components/chat/PlanBar": { PlanBar: empty },
    "components/chat/OutboxBar": { OutboxBar: empty },
    "components/chat/SelectionToolbar": { QUOTE_TO_COMPOSER_EVENT: "quote", SEND_TO_COMPOSER_EVENT: "send" },
    "components/chat/widgets/ImageMarker": { ImageThumb: empty },
    "lib/devMode": { useDevMode: () => false },
    "lib/chat/api": { chatApi: {
      agentSettings: () => new Promise(empty), suggestReply: () => new Promise(empty),
      listCustomSkills: async () => [{ id: "s1", name: "第三章口诀", enabled: true, description: "", subjectId: null }],
      workspaceTree: async () => ({ workspace: "", name: "", entries: [] }),
      listSubjects: async () => [{ id: "ds", name: "数据结构" }, { id: "os", name: "操作系统" }],
    } },
    "lib/api/material-client": { createMaterialClient: () => ({ list: list ?? (async () => materials) }) },
  });
  if (uploads) {
    const { attachmentApi } = load("lib/chat/attachments.ts");
    attachmentApi.upload = async (cid, file) => {
      uploads.push(`file:${cid}:${file.name}`);
      return { id: "doc-1", name: file.name, kind: "docx", units: 1, unitLabel: "节", outline: [], notes: [], subjectId: null };
    };
    load("lib/api/vision-client.ts").uploadImage = async (file) => {
      uploads.push(`image:${file.name}`);
      return { marker: "[[kg-image:img_abcdefghijklmnop]]" };
    };
  }
  const { Composer, ComposerCovered, detectTrigger } = load("components/chat/Composer.tsx");
  const events = load("components/chat/widgets/widgetEvents.ts");
  const previous = Object.fromEntries(["ResizeObserver", "sessionStorage", "requestAnimationFrame"].map((key) => [key, globalThis[key]]));
  const session = new Map();
  Object.assign(globalThis, {
    ResizeObserver: class { observe() {} disconnect() {} },
    sessionStorage: { getItem: (key) => session.get(key) ?? null, setItem: (key, value) => session.set(key, value) },
    requestAnimationFrame: empty,
  });
  t.after(() => Object.assign(globalThis, previous));
  function Host() {
    const [draft, setDraft] = React.useState(initial);
    state.draft = draft;
    return h(ComposerCovered.Provider, { value: covered }, h(Composer, {
      value: draft, onChange: setDraft, onSend: empty, onStop: empty, phase: null, busy: false, autoFocusKey: "x",
      conversationId: "main", subjectId: "ds", acceptUnscoped: true, ...props,
    }));
  }
  const container = await mount(t, h(Host));
  Object.assign(Object.getPrototypeOf(container), {
    scrollIntoView() {}, getBoundingClientRect: () => ({ top: 500, bottom: 530 }),
  });
  const box = () => all(container, (node) => node.tagName === "TEXTAREA")[0];
  const settle = () => act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
  const ui = {
    state, events, detectTrigger, container, settle,
    async type(text) {
      await act(async () => input(box(), text));
      await settle();
    },
    options: () => all(container, (node) => node.getAttribute?.("role") === "option"),
    items: () => all(container, (node) => node.getAttribute?.("role") === "menuitem"),
    click: async (node) => { await act(async () => dispatch(node, "click")); await settle(); },
    text: () => container.textContent,
    dropZone: () => all(container, (node) => (node.getAttribute?.("class") ?? node.className) === "box")[0],
  };
  return ui;
}

const marker = (item) => `[[file:${item.id}|${item.title}]]`;

test("@ 触发：中文后面直接 @ 也弹出，邮箱不弹", async (t) => {
  const { detectTrigger } = await setup(t);
  assert.deepEqual(detectTrigger("帮我看@讲义", 6), { start: 3, query: "讲义" });
  assert.deepEqual(detectTrigger("看看 @", 4), { start: 3, query: "" });
  assert.equal(detectTrigger("me@example", 10), null);
  assert.equal(detectTrigger("a.b-@x", 6), null);
});

test("@ 不输文字时先列本空间和通用资料，输入后其他空间也能搜到", async (t) => {
  const ui = await setup(t);
  await ui.type("@");
  const names = ui.options().map((node) => node.textContent);
  assert.match(names[0], /第三章 队列.*数据结构 · 12 页/);
  assert.match(names[1], /第三章 栈/);
  assert.match(names[2], /通用讲义.*通用资料/);
  assert.ok(!names.some((name) => name.includes("进程")), names.join("\n"));
  await ui.type("@第三章");
  const found = ui.options().map((node) => node.textContent);
  assert.equal(found.length, 4);
  assert.match(found[2], /第三章 进程.*操作系统 · 12 张幻灯片/);
  assert.match(found[3], /第三章口诀.*Skill/);
});

test("选中资料变成附件，@ 和搜索词去掉，其余文字和图片保留", async (t) => {
  const ui = await setup(t, {}, { initial: "[[kg-image:img_abcdefghijklmnop]]\n" });
  await ui.type("帮我讲讲@进程");
  await ui.click(ui.options()[0]);
  assert.equal(ui.state.draft, `${marker(LIBRARY[1])}\n[[kg-image:img_abcdefghijklmnop]]\n帮我讲讲`);
  assert.ok(ui.text().includes("第三章 进程.pptx"));
  await ui.type("帮我讲讲@进程");
  await ui.click(ui.options()[0]);
  assert.equal(ui.state.draft.split("[[file:").length, 2, "同一份只挂一次");
});

test("选中技能仍然写进文字", async (t) => {
  const ui = await setup(t);
  await ui.type("用@口诀");
  await ui.click(ui.options()[0]);
  assert.equal(ui.state.draft, "用@[第三章口诀] ");
});

test("最多五份，第六份给提示，不会漏进正文", async (t) => {
  const many = Array.from({ length: 6 }, (_, index) => material(`d${index}`, `讲义${index}.pdf`, "ds"));
  const ui = await setup(t, {}, { materials: many, initial: `${many.slice(0, 5).map(marker).join("\n")}\n问题` });
  await act(async () => { assert.equal(ui.events.attachInComposer(null, many[5]), true); });
  assert.equal(ui.state.draft, `${many.slice(0, 5).map(marker).join("\n")}\n问题`);
  assert.ok(ui.text().includes("每条消息最多 5 个文件附件"));
});

test("资料列表读失败时说明原因，不显示成没有资料", async (t) => {
  const ui = await setup(t, {}, { list: async () => { throw new Error("offline"); } });
  await ui.type("@进程");
  assert.equal(ui.options().length, 0);
  assert.ok(ui.text().includes("资料列表没有读出来"));
});

test("@ 后面接着写正文、没有匹配时收起菜单", async (t) => {
  const ui = await setup(t);
  await ui.type("@找不到");
  assert.ok(ui.text().includes("没有匹配的资料或 Skill"));
  await ui.type("@这一段其实是普通正文");
  assert.ok(!ui.text().includes("没有匹配的资料或 Skill"));
});

test("“+”菜单从资料库选：列全部资料，可以搜索", async (t) => {
  const ui = await setup(t, { conversationId: null, subjectId: null, hero: true });
  await ui.click(all(ui.container, (node) => node.getAttribute?.("aria-label") === "composer.addMore")[0]);
  await ui.click(ui.items().find((node) => node.textContent.includes("composer.library")));
  assert.equal(ui.items().length, 4);
  assert.match(ui.items()[0].textContent, /通用讲义/, "普通对话里没归类的排在前面");
  await ui.click(ui.items().find((node) => node.textContent.includes("栈")));
  assert.equal(ui.state.draft, `${marker(LIBRARY[2])}\n`);
  assert.equal(ui.items().length, 0);
});

test("就这份资料提问：只挂附件，已经写的文字不动；只有对应的输入框响应", async (t) => {
  const ui = await setup(t, {}, { initial: "这段我没看懂" });
  await act(async () => { assert.equal(ui.events.attachInComposer("thread-1", LIBRARY[0]), false); });
  assert.equal(ui.state.draft, "这段我没看懂");
  await act(async () => { assert.equal(ui.events.attachInComposer(null, LIBRARY[0]), true); });
  assert.equal(ui.state.draft, `${marker(LIBRARY[0])}\n这段我没看懂`);
});

test("上面盖着页面阅读层时，底下的输入框不接外面来的资料", async (t) => {
  const ui = await setup(t, {}, { covered: true });
  await act(async () => { assert.equal(ui.events.attachInComposer("main", LIBRARY[0]), false); });
  assert.equal(ui.state.draft, "");
});

function drag(payload) {
  const type = "application/x-knowgap-material";
  return { dataTransfer: { types: [type], files: [], dropEffect: "", getData: (key) => (key === type ? JSON.stringify(payload) : "") } };
}

test("把资料拖进输入框挂成附件；文件夹给提示", async (t) => {
  const ui = await setup(t, {}, { initial: "看这个" });
  const over = drag({});
  await act(async () => dispatch(ui.dropZone(), "dragover", over));
  assert.equal(over.dataTransfer.dropEffect, "copy");
  await act(async () => dispatch(ui.dropZone(), "drop", drag({ kind: "folder", id: "f1" })));
  assert.equal(ui.state.draft, "看这个");
  assert.ok(ui.text().includes("文件夹不能整个引用"));
  await act(async () => dispatch(ui.dropZone(), "drop", drag({ kind: "material", id: "m1", title: "第三章 栈.pdf", pageCount: 12, subjectId: "ds" })));
  assert.equal(ui.state.draft, `${marker(LIBRARY[2])}\n看这个`);
});

test("助理的精简输入框：能引用和上传，只列它用得上的入口", async (t) => {
  const ui = await setup(t, { compact: true, subjectId: null });
  await ui.type("@第三章");
  const names = ui.options().map((node) => node.textContent);
  assert.equal(names.length, 3);
  assert.ok(!names.some((name) => name.includes("Skill")) && !ui.text().includes("Skill"));
  await ui.click(ui.options()[0]);
  const [first] = ui.state.draft.split("\n");
  assert.match(first, /^\[\[file:(o1|m1|m2)\|/);
  assert.ok(!ui.text().includes("出题自测"), "教学用的快捷按钮不出现");
  await act(async () => dispatch(ui.dropZone(), "drop", drag({ kind: "material", id: "g1", title: "通用讲义.pdf" })));
  assert.equal(ui.state.draft.split("\n")[1], marker(LIBRARY[0]));
  await ui.click(all(ui.container, (node) => node.getAttribute?.("aria-label") === "composer.addMore")[0]);
  assert.deepEqual(ui.items().map((node) => node.textContent), ["composer.attach", "composer.library"]);
});

test("助理里粘贴、拖入的文件和图片都会上传", async (t) => {
  const uploads = [];
  const ui = await setup(t, { compact: true, subjectId: null, conversationId: "asst" }, { initial: "看看这个", uploads });
  await act(async () => dispatch(ui.dropZone(), "drop", {
    preventDefault() {}, dataTransfer: { types: ["Files"], files: [{ name: "课程表.docx", type: "", size: 3 }] },
  }));
  await ui.settle();
  const textarea = all(ui.container, (node) => node.tagName === "TEXTAREA")[0];
  await act(async () => dispatch(textarea, "paste", {
    preventDefault() {}, clipboardData: { files: [{ name: "截图.png", type: "image/png", size: 3 }] },
  }));
  await ui.settle();
  assert.deepEqual(uploads, ["file:asst:课程表.docx", "image:截图.png"]);
  assert.equal(ui.state.draft, "[[file:doc-1|课程表.docx]]\n[[kg-image:img_abcdefghijklmnop]]\n看看这个");
});

test("待发送列表显示文件名而不是标记，修改文字时附件保留", async (t) => {
  const saved = [];
  let content = `${marker(LIBRARY[2])}\n先讲定义`;
  const load = makeLoader({
    "components/LanguageProvider": { useI18n: () => ({ tx }) },
    "lib/chat/api": { chatApi: {
      outbox: async () => ({ paused: false, items: [{ id: "q1", content }] }),
      editQueued: async (_cid, id, next) => { saved.push([id, next]); content = next; return { paused: false, items: [{ id, content }] }; },
    } },
  });
  const { OutboxBar } = load("components/chat/OutboxBar.tsx");
  const container = await mount(t, h(OutboxBar, { conversationId: "main" }));
  await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
  assert.ok(container.textContent.includes("「第三章 栈.pdf」 先讲定义"));
  assert.ok(!container.textContent.includes("[[file:"));
  await act(async () => dispatch(all(container, (node) => node.textContent === "修改" && node.tagName === "BUTTON")[0], "click"));
  const area = all(container, (node) => node.tagName === "TEXTAREA")[0];
  assert.equal(area.value, "先讲定义");
  await act(async () => input(area, "先讲例子"));
  await act(async () => dispatch(all(container, (node) => node.tagName === "FORM")[0], "submit"));
  assert.deepEqual(saved, [["q1", `${marker(LIBRARY[2])}\n先讲例子`]]);
});
