const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

function loadDeriveInstantSuggestion() {
  const file = path.join(__dirname, "../src/components/chat/Composer.tsx");
  const source = fs.readFileSync(file, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const mod = { exports: {} };
  const stub = new Proxy(() => null, {
    get: (_t, key) => (key === "__esModule" ? true : stub),
    apply: () => null,
  });
  const fakeRequire = (id) => {
    if (id === "react/jsx-runtime") return { jsx: () => null, jsxs: () => null, Fragment: "Fragment" };
    return stub;
  };
  new Function("exports", "require", "module", outputText)(mod.exports, fakeRequire, mod);
  return mod.exports.deriveInstantSuggestion;
}

function msg(content) {
  return [{ id: "m1", role: "assistant", status: "complete", content }];
}

test("AI 可能在等作答时不抢先填建议，交给后端判断", () => {
  const derive = loadDeriveInstantSuggestion();
  const widget = (type) => "```knowgap-widget\n" + JSON.stringify({ type, question: "判满条件是什么" }) + "\n```";
  for (const content of [
    "队列判满时 front 和 rear 是什么关系？",
    "队列判满时 front 和 rear 是什么关系？\n\n想一想再告诉我，不确定也没关系。",
    "举个例子，例如数组长度为 5、front=0、rear=4 时，再入队会发生什么？",
    "你觉得哪个条件成立？\n\n- A. front == rear\n- B. (rear + 1) % n == front\n- C. 都不对",
    widget("micro_quiz"),
    `${widget("step_simulator")}\n${widget("micro_quiz")}`,
    widget("code_playground"),
  ]) assert.equal(derive(msg(content)), "", content);
});

test("陈述结尾照常给建议：代码里的问号不算提问，「例如」不当成选题", () => {
  const derive = loadDeriveInstantSuggestion();
  for (const content of [
    "栈是一种后进先出的数据结构。",
    "```python\n# 这里会越界吗？\nx = 1\n```\n这段代码会安全处理边界情况。",
    "三元表达式写成 `cond ? a : b`，表示条件成立取 a。",
    "例如我们往队尾插入一个元素，此时 rear 指针往后移动一位。",
  ]) {
    const suggestion = derive(msg(content));
    assert.ok(suggestion, content);
    assert.ok(!suggestion.includes("我们先从"), suggestion);
  }
  assert.match(derive(msg("接下来先看判满条件。")), /我们先从「判满条件」开始/);
});
