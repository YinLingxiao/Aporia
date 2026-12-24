const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, mount } = require("./component-dom.cjs");

const h = React.createElement;
const file = path.join(__dirname, "../src/hooks/useDismissablePanel.ts");
const mod = { exports: {} };
new Function("module", "exports", "require", ts.transpileModule(fs.readFileSync(file, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
}).outputText)(mod, mod.exports, require);
const { useDismissablePanel } = mod.exports;

/** Enough of the selector syntax for the lists the hook uses. */
function matches(node, selectors) {
  return selectors.split(",").some((selector) => {
    const [, tag, attributes] = /^\s*([a-z]*)(.*)$/.exec(selector);
    return (!tag || node.tagName === tag.toUpperCase())
      && [...attributes.matchAll(/\[([\w-]+)(?:='([^']*)')?\]/g)].every(([, name, value]) => (
        value === undefined ? node.getAttribute(name) !== null : node.getAttribute(name) === value));
  });
}

async function setup(t, { inspectorEscape = true } = {}) {
  let show;
  function Layer({ id, onClose, escape }) {
    const ref = React.useRef(null);
    useDismissablePanel(true, ref, onClose, { escape });
    return h("aside", { ref, id }, h("p", { id: `${id}-text` }, id));
  }
  function Host() {
    const [open, setOpen] = React.useState({ space: true, inspector: false, menu: false });
    show = { open, set: (next) => setOpen((now) => ({ ...now, ...next })) };
    return h("div", null,
      h("nav", { id: "sidebar" }),
      h("main", null,
        h("div", { id: "blank" }),
        h("button", { id: "button" }, h("span", { id: "label" })),
        h("textarea", { id: "typing" }),
        h("div", { "data-keep-panel": "" }, h("i", { id: "card" })),
        open.space && h(Layer, { id: "space", onClose: () => setOpen((now) => ({ ...now, space: false })) }),
        open.inspector && h(Layer, { id: "inspector", escape: inspectorEscape, onClose: () => setOpen((now) => ({ ...now, inspector: false })) })),
      open.menu && h("div", { role: "menu" }));
  }
  const tree = await mount(t, h(Host));
  const ElementClass = tree.constructor;
  const previous = globalThis.Element;
  globalThis.Element = ElementClass;
  let selected = "";
  window.getSelection = () => ({ toString: () => selected });
  document.querySelector = (selectors) => all(document, (node) => node.nodeType === 1 && matches(node, selectors))[0] ?? null;
  ElementClass.prototype.closest = function closest(selectors) {
    for (let node = this; node?.nodeType === 1; node = node.parentNode) if (matches(node, selectors)) return node;
    return null;
  };
  ElementClass.prototype.contains = function contains(target) {
    for (let node = target; node; node = node.parentNode) if (node === this) return true;
    return false;
  };
  t.after(() => { globalThis.Element = previous; });
  const at = (id) => all(tree, (node) => node.nodeType === 1 && node.getAttribute("id") === id)[0];
  const click = (id, moved = 0) => act(() => {
    dispatch(at(id), "pointerdown", { clientX: 0, clientY: 0, button: 0 });
    dispatch(at(id), "click", { clientX: moved, clientY: 0, button: 0 });
  });
  const escape = (fields = {}) => act(() => {
    window.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape", ...fields }));
  });
  return { click, escape, state: () => show.open, set: (next) => act(() => show.set(next)), select: (text) => { selected = text; } };
}

test("a click on an empty part of the main area closes the panel", async (t) => {
  const app = await setup(t);
  await app.click("blank");
  assert.equal(app.state().space, false);
});

test("using the page does not close the panel", async (t) => {
  const app = await setup(t);
  for (const id of ["button", "label", "typing", "card", "space-text", "sidebar"]) {
    await app.click(id);
    assert.equal(app.state().space, true, id);
  }
  await app.click("blank", 40); // a drag that ended here
  app.select("selected words");
  await app.click("blank");
  app.select("");
  assert.equal(app.state().space, true);
  await app.set({ menu: true }); // this click belongs to the open menu
  await app.click("blank");
  await app.escape();
  assert.equal(app.state().space, true);
});

test("one click or Escape closes only the panel opened last", async (t) => {
  const app = await setup(t);
  await app.set({ inspector: true });
  await app.click("space-text");
  assert.deepEqual([app.state().inspector, app.state().space], [false, true]);
  await app.set({ inspector: true });
  await app.escape();
  assert.deepEqual([app.state().inspector, app.state().space], [false, true]);
  await app.escape({ isComposing: true });
  assert.equal(app.state().space, true);
  await app.escape();
  assert.equal(app.state().space, false);
});

test("a panel that handles Escape itself keeps the one below open", async (t) => {
  const app = await setup(t, { inspectorEscape: false });
  await app.set({ inspector: true });
  await app.escape();
  assert.deepEqual([app.state().inspector, app.state().space], [true, true]);
});
