const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function load(file) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../src", file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", outputText)(mod, mod.exports, () => ({}));
  return mod.exports;
}
const { acceptPlanEvent } = load("components/chat/PlanBarModel.ts");
const { mapPlan } = load("lib/chat/plan.ts");
const plan = (owner, version, ...steps) => mapPlan({
  conversation_id: owner, version, steps: steps.map(([id, status, thread]) => ({ id, title: id, status, thread_id: thread })),
});
const event = (conversationId, value) => ({ conversationId, plan: value });

test("ticking a step in a branch updates the main line's list", () => {
  const before = plan("main", 2, ["a", "in_progress", "t1"], ["b", "pending"]);
  const after = plan("main", 3, ["a", "done", "t1"], ["b", "in_progress", "t1"]);
  const next = acceptPlanEvent(before, event("t1", after), "main");
  assert.deepEqual(next.steps.map((step) => step.status), ["done", "in_progress"]);
  assert.equal(next.conversationId, "main");
  assert.equal(acceptPlanEvent(next, event("t1", before), "main"), null, "旧事件不能把进度倒回去");
  assert.equal(acceptPlanEvent(null, event("t1", after), "main").version, 3);
});

test("a branch switches to the main route once linked and does not fall back to its own list", () => {
  const own = plan("t1", 9, ["x", "in_progress"]);
  const route = plan("main", 1, ["a", "in_progress", "t1"]);
  const next = acceptPlanEvent(own, event("main", route), "t1");
  assert.equal(next.ownerId, "main");
  assert.equal(acceptPlanEvent(next, event("t1", plan("t1", 10, ["x", "done"])), "t1"), null);
  assert.ok(acceptPlanEvent({ ...next, steps: [] }, event("t1", plan("t1", 10, ["x", "done"])), "t1"));
});

test("unrelated plans are ignored", () => {
  const mine = plan("main", 2, ["a", "pending"]);
  assert.equal(acceptPlanEvent(mine, event("t2", plan("t2", 5, ["z", "done"])), "main"), null);
  assert.equal(acceptPlanEvent(null, event("main", mine), "t9"), null);
  assert.equal(acceptPlanEvent(null, event("main", mine), null), null);
});
