// 写回电脑上的原文件：只盖掉这份修改经过的版本，先备份，可撤销；路径不能从页面传进来。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLocalFiles, CHANNELS, BACKUP_DIR, LINKS_FILE } = require("../localFiles");

const sha = (data) => createHash("sha256").update(data).digest("hex");

/** 假后端：一份资料 m1，AI 改出来的若干文件；PUT content 记录下来 */
function setup(t, { name = "报告.docx", original = "原文", fsOverride = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kg-local-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, name);
  fs.writeFileSync(target, original);
  const material = { data: Buffer.from(original), puts: 0, exists: true };
  const files = {};
  const reply = (status, body) => ({ status, data: Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body ?? {})) });
  const request = async (method, api, body) => {
    const [, kind, id, action] = /^\/api\/(materials|files)\/([^/]+)\/(\w+)$/.exec(api);
    if (kind === "materials") {
      if (!material.exists) return reply(404);
      if (method === "PUT") { material.data = Buffer.from(body); material.puts += 1; return reply(200, {}); }
      return reply(200, { sha256: sha(material.data) });
    }
    if (!files[id]) return reply(404);
    if (action === "download") return reply(200, files[id].data);
    const { data, ...origin } = files[id];
    return reply(200, { root_id: "m1", name, lost: [], sha256: sha(data), ...origin });
  };
  const dir = path.join(root, "data");
  const make = (override = fsOverride) => createLocalFiles({ fs: { ...fs, ...override }, path, dir, request, wait: async () => {} });
  const edit = (id, text, lineage, extra = {}) => { files[id] = { data: Buffer.from(text), lineage: lineage.map((item) => sha(Buffer.from(item))), ...extra }; };
  return { root, dir, target, material, files, make, local: make(), edit, disk: () => fs.readFileSync(target, "utf8"), leftovers: () => fs.readdirSync(root).filter((item) => item.endsWith(".tmp")) };
}

test("write back replaces the original, keeps a backup, updates the library and can be undone after a restart", async (t) => {
  const box = setup(t);
  assert.equal(await box.local.link(box.target, "m1"), true);
  box.edit("f1", "改过", ["原文"]);
  assert.deepEqual(await box.local.status("f1"), { state: "ready", path: fs.realpathSync.native(box.target) });
  assert.equal((await box.local.writeBack("f1")).state, "written");
  assert.equal(box.disk(), "改过");
  assert.equal(box.material.data.toString(), "改过");
  assert.deepEqual(box.leftovers(), []);

  const later = box.make();
  assert.equal((await later.status("f1")).undoable, true);
  assert.equal((await later.undo("f1")).state, "ready");
  assert.equal(box.disk(), "原文");
  assert.equal(box.material.data.toString(), "原文");
  assert.deepEqual(fs.readdirSync(path.join(box.dir, BACKUP_DIR)), []);
});

test("an edit made from an older version never overwrites a newer one", async (t) => {
  const box = setup(t);
  await box.local.link(box.target, "m1");
  box.edit("a", "改 A", ["原文"]);
  box.edit("b", "改 B", ["原文"]);
  box.edit("a2", "改 A 再改", ["原文", "改 A"]);
  await box.local.writeBack("a");
  assert.equal((await box.local.writeBack("b")).state, "changed");
  assert.equal(box.disk(), "改 A");
  assert.equal((await box.local.writeBack("a2")).state, "written");
  assert.equal(box.disk(), "改 A 再改");
  assert.equal((await box.local.status("a")).state, "superseded");
  assert.equal((await box.local.undo("a")).state, "superseded");
  assert.equal((await box.local.status("b")).state, "changed");
  assert.equal(box.disk(), "改 A 再改");
  await box.local.undo("a2");
  assert.equal(box.disk(), "改 A");
  assert.equal((await box.local.undo("a")).state, "ready");
  assert.equal(box.disk(), "原文");
});

test("changes the user made on disk are never lost, and are read into the library", async (t) => {
  const box = setup(t);
  await box.local.link(box.target, "m1");
  assert.deepEqual(await box.local.sync(["m1", "m-other", "../x"]), []);
  box.edit("f1", "AI 改的", ["原文"]);
  fs.writeFileSync(box.target, "用户自己又改了一大段");
  assert.equal((await box.local.writeBack("f1")).state, "changed");
  assert.equal(box.disk(), "用户自己又改了一大段");
  assert.equal(box.material.puts, 0);
  assert.equal((await box.local.status("f1")).state, "changed"); // 看到提示时，新内容已经读进资料库
  assert.equal(box.material.data.toString(), "用户自己又改了一大段");
  assert.deepEqual(await box.local.sync(["m1"]), []);
  assert.equal(box.material.puts, 1);

  box.edit("f2", "在新版本上改的", ["用户自己又改了一大段"]);
  await box.local.writeBack("f2");
  fs.writeFileSync(box.target, "写回之后手动加了几句");
  assert.equal((await box.local.undo("f2")).state, "changed");
  assert.equal(box.disk(), "写回之后手动加了几句");
});

test("a file saved while the write is being prepared is left alone", async (t) => {
  const box = setup(t);
  await box.local.link(box.target, "m1");
  box.edit("f1", "改过", ["原文"]);
  const promises = { ...fs.promises, open: async (...args) => {
    fs.writeFileSync(box.target, "这一刻用户按了保存");
    return fs.promises.open(...args);
  } };
  const racing = box.make({ promises });
  assert.equal((await racing.writeBack("f1")).state, "changed");
  assert.equal(box.disk(), "这一刻用户按了保存");
  assert.deepEqual(box.leftovers(), []);
});

test("missing, blocked and unrelated files are reported without writing anything", async (t) => {
  const box = setup(t);
  assert.equal((await box.local.status("f-none")).state, "none");
  box.edit("f1", "改过", ["原文"]);
  assert.equal((await box.local.status("f1")).state, "none"); // 没有记住位置
  await box.local.link(box.target, "m1");
  box.edit("lossy", "改过", ["原文"], { lost: ["图表"] });
  assert.equal((await box.local.writeBack("lossy")).state, "none");
  box.edit("other", "改过", ["原文"], { name: "报告.pdf" });
  assert.equal((await box.local.writeBack("other")).state, "none");
  assert.equal(box.disk(), "原文");
  fs.rmSync(box.target);
  assert.equal((await box.local.writeBack("f1")).state, "missing");
  assert.equal(fs.existsSync(box.target), false);
  box.material.exists = false;
  fs.writeFileSync(box.target, "新的内容");
  assert.deepEqual(await box.local.sync(["m1"]), []);
  assert.equal((await box.local.status("f1")).state, "none"); // 资料删掉后不再跟踪这个文件
});

test("linking needs the exact file that was uploaded", async (t) => {
  const box = setup(t);
  const other = path.join(box.root, "别的.docx");
  fs.writeFileSync(other, "别的内容");
  for (const [target, id] of [[other, "m1"], ["报告.docx", "m1"], [box.root, "m1"], ["", "m1"], [box.target, "../m1"]]) {
    assert.equal(await box.local.link(target, id).catch(() => false), false, `${target} ${id}`);
  }
  assert.equal(fs.existsSync(path.join(box.dir, LINKS_FILE)), false);
});

test("a rename refused by the system leaves the original untouched and asks to close the other program", async (t) => {
  const box = setup(t);
  await box.local.link(box.target, "m1");
  box.edit("f1", "改过", ["原文"]);
  let tries = 0;
  const blocked = box.make({ promises: { ...fs.promises, rename: async (from, to) => {
    if (to === fs.realpathSync.native(box.target)) { tries += 1; throw Object.assign(new Error("locked"), { code: "EPERM" }); }
    return fs.promises.rename(from, to);
  } } });
  assert.equal((await blocked.writeBack("f1")).state, "busy");
  assert.equal(tries, 3);
  assert.equal(box.disk(), "原文");
  assert.deepEqual(box.leftovers(), []);
  assert.equal((await box.local.writeBack("f1")).state, "written"); // 关掉之后再点一次就行
});

test("a file held open by another program is reported as busy on Windows", { skip: process.platform !== "win32" }, async (t) => {
  const box = setup(t);
  await box.local.link(box.target, "m1");
  box.edit("f1", "改过", ["原文"]);
  // 和 Word 打开文档一样：允许别人读，不允许改名或写入
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command",
    "$f=[IO.File]::Open($env:KG_TARGET,'Open','ReadWrite','Read'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()"],
  { env: { ...process.env, KG_TARGET: box.target }, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise((resolve) => holder.on("exit", resolve));
  await new Promise((resolve, reject) => { holder.stdout.once("data", resolve); holder.once("error", reject); holder.once("exit", () => reject(new Error("没能占用文件"))); });
  assert.equal((await box.local.writeBack("f1")).state, "busy");
  holder.stdin.end("\n");
  await exited;
  assert.equal(box.disk(), "原文");
  assert.deepEqual(box.leftovers(), []);
  assert.equal((await box.local.writeBack("f1")).state, "written");
});

test("the page can neither pass a path nor act from an untrusted frame", async (t) => {
  const box = setup(t);
  const handlers = {};
  box.local.register({ handle: (channel, handler) => { handlers[channel] = handler; } }, (event) => event.trusted);
  assert.deepEqual(Object.keys(handlers), CHANNELS);
  for (const channel of CHANNELS) assert.throws(() => handlers[channel]({ trusted: false }, "f1"), /不允许/);
  for (const bad of ["C:\\Windows\\win.ini", "../f1", "", null, {}]) {
    assert.throws(() => handlers["local-files:write-back"]({ trusted: true }, bad), /无效/);
  }
  const preload = fs.readFileSync(path.join(__dirname, "../preload.js"), "utf8");
  assert.match(preload, /webUtils\.getPathForFile\(file\)/);
  const packaged = JSON.parse(fs.readFileSync(path.join(__dirname, "../package.json"), "utf8")).build.files;
  const required = [...fs.readFileSync(path.join(__dirname, "../main.js"), "utf8").matchAll(/require\("\.\/([\w-]+)"\)/g)].map((match) => `${match[1]}.js`);
  for (const name of required) assert.ok(packaged.includes(name), `${name} 没有打进安装包`);
});
