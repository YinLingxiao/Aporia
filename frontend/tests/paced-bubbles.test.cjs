// 助理像人发消息：写完一条发一条，中间停顿；对话和学习空间不走这一套。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, mount } = require("./component-dom.cjs");

const h = React.createElement;
let reduced = false;
const box = { exports: {} };
new Function("module", "exports", "require", ts.transpileModule(
  fs.readFileSync(path.join(__dirname, "../src/hooks/usePacedBubbles.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText)(box, box.exports, (id) => (id === "react" ? React : { motionReduced: () => reduced }));
const { usePacedBubbles, typingDelay, readyBubbles } = box.exports;

async function talk(t, initial) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let update;
  let settled = 0;
  function Reply() {
    const [props, setProps] = React.useState({ text: "", live: true, fresh: true, rush: false, paused: false, ...initial });
    update = (next) => act(async () => setProps((old) => ({ ...old, ...next })));
    const ref = React.useRef(null);
    const stack = React.useCallback(() => ref.current && { children: ref.current.childNodes }, []);
    const { limit, typing } = usePacedBubbles({ ...props, stack, onSettled: () => { settled += 1; } });
    const parts = props.text.split("\n\n").filter(Boolean);
    return h("main", { "data-typing": String(typing), "data-shown": String(Math.min(limit, parts.length)) },
      h("section", { ref }, parts.map((part, index) => h("p", { key: index }, part))));
  }
  const container = await mount(t, h(Reply));
  const main = () => all(container, (node) => node.tagName === "MAIN")[0];
  return {
    update,
    wait: (ms) => act(async () => t.mock.timers.tick(ms)),
    shown: () => Number(main().getAttribute("data-shown")),
    typing: () => main().getAttribute("data-typing") === "true",
    settled: () => settled,
  };
}

test("停顿随下一条的长短变化，条数多时越发越快", () => {
  assert.ok(typingDelay(5) < typingDelay(40) && typingDelay(40) < typingDelay(75));
  assert.equal(typingDelay(5000), 1700);
  assert.ok(typingDelay(75, 9) < typingDelay(75, 3) / 2);
  assert.equal(readyBubbles(3, true, 20), 2);
  assert.equal(readyBubbles(3, true, 400), 3, "太长的一条不等写完");
  assert.equal(readyBubbles(3, false, 20), 3);
});

test("模型一口气写完，也是一条条发出来", async (t) => {
  const reply = await talk(t);
  assert.ok(reply.typing());
  await reply.update({ text: "第一条。\n\n第二条。\n\n第三条。", live: false });
  await reply.wait(0);
  assert.equal(reply.shown(), 1);
  assert.ok(reply.typing());
  await reply.wait(300);
  assert.equal(reply.shown(), 1);
  await reply.wait(500);
  assert.equal(reply.shown(), 2);
  assert.equal(reply.settled(), 0);
  await reply.wait(800);
  assert.equal(reply.shown(), 3);
  assert.equal(reply.typing(), false);
  assert.equal(reply.settled(), 1);
});

test("没写完的一条先不露面，写得慢时不再额外等", async (t) => {
  const reply = await talk(t);
  await reply.update({ text: "第一条才写到一" });
  await reply.wait(50);
  assert.equal(reply.shown(), 0);
  await reply.update({ text: "第一条才写到一半，现在写完了。\n\n第二" });
  await reply.wait(0);
  assert.equal(reply.shown(), 1);
  await reply.wait(5000);
  assert.equal(reply.shown(), 1);
  await reply.update({ text: "第一条才写到一半，现在写完了。\n\n第二条。", live: false });
  await reply.wait(0);
  assert.equal(reply.shown(), 2);
});

test("旧消息、切回来的回复、又发了新消息、减弱动效：都不慢慢放", async (t) => {
  const text = "一\n\n二\n\n三";
  await t.test("旧消息", async (s) => assert.equal((await talk(s, { text, live: false, fresh: false })).shown(), 3));
  await t.test("切回来", async (s) => {
    const reply = await talk(s, { text, live: true, fresh: false });
    assert.equal(reply.shown(), 2);
  });
  await t.test("又发了新消息", async (s) => {
    const reply = await talk(s, { text, live: false });
    await reply.update({ rush: true });
    assert.equal(reply.shown(), 3);
    assert.equal(reply.settled(), 1);
  });
  await t.test("减弱动效", async (s) => {
    reduced = true;
    s.after(() => { reduced = false; });
    assert.equal((await talk(s, { text, live: false })).shown(), 3);
  });
});

test("选中文字时先停住，松开再继续", async (t) => {
  const reply = await talk(t, { text: "一\n\n二", live: false });
  await reply.wait(0);
  await reply.update({ paused: true });
  await reply.wait(5000);
  assert.equal(reply.shown(), 1);
  await reply.update({ paused: false });
  await reply.wait(0);
  assert.equal(reply.shown(), 2);
});
