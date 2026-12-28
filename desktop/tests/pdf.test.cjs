// 导出 PDF：文件名、取消、写不进去、生成失败，以及打包时带上这个文件。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pdfFileName, savePdf } = require("../pdf");

const read = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8").replace(/\r\n/g, "\n");

function desk({ print = async () => Buffer.from("%PDF"), choose = { canceled: false, filePath: "D:/导出/提纲.pdf" }, write = async () => {} } = {}) {
  const calls = { print: [], dialog: [], write: [] };
  const window = { webContents: { printToPDF: async (options) => { calls.print.push(options); return print(); } } };
  const options = {
    path, folder: "C:/Users/me/Documents", name: "提纲", window,
    fs: { promises: { writeFile: async (...args) => { calls.write.push(args); return write(); } } },
    dialog: { showSaveDialog: async (owner, value) => { calls.dialog.push([owner, value]); return choose; } },
  };
  return { calls, window, save: (extra) => savePdf({ ...options, ...extra }) };
}

test("the file name drops characters Windows refuses and never ends up empty or reserved", () => {
  assert.equal(pdfFileName("马原：第1章/背诵?提纲"), "马原：第1章 背诵 提纲.pdf");
  assert.equal(pdfFileName("  a\n\tb. . "), "a b.pdf");
  assert.equal(pdfFileName("///"), "页面.pdf");
  assert.equal(pdfFileName(undefined), "页面.pdf");
  assert.equal(pdfFileName("con"), "_con.pdf");
  assert.equal(pdfFileName("..\\..\\secret"), ".. .. secret.pdf");
  assert.equal(pdfFileName("长".repeat(300)).length, 84);
});

test("the page is laid out first, then saved where the user chose", async () => {
  const app = desk();
  assert.deepEqual(await app.save(), { saved: true });
  assert.deepEqual(app.calls.print, [{ printBackground: true, preferCSSPageSize: true }]);
  assert.equal(app.calls.dialog[0][0], app.window);
  assert.equal(app.calls.dialog[0][1].defaultPath, path.join("C:/Users/me/Documents", "提纲.pdf"));
  assert.deepEqual(app.calls.write, [["D:/导出/提纲.pdf", Buffer.from("%PDF")]]);
});

test("cancelling writes nothing and is not an error", async () => {
  const app = desk({ choose: { canceled: true, filePath: "" } });
  assert.deepEqual(await app.save(), { saved: false });
  assert.equal(app.calls.write.length, 0);
});

test("failures come back as something the user can act on", async () => {
  const fail = (code) => async () => { throw Object.assign(new Error("raw"), { code }); };
  for (const code of ["EBUSY", "EPERM", "EACCES"]) {
    assert.match((await desk({ write: fail(code) }).save()).error, /正被其他程序打开/);
  }
  assert.match((await desk({ write: fail("ENOSPC") }).save()).error, /换个位置/);
  const broken = desk({ print: fail("X") });
  assert.match((await broken.save()).error, /没有生成出 PDF/);
  assert.equal(broken.calls.dialog.length, 0);
});

test("the module is packaged and only the app's own pages can use it", () => {
  assert.ok(JSON.parse(read("package.json")).build.files.includes("pdf.js"));
  assert.match(read("main.js"), /ipcMain\.handle\("pdf:save", \(event, name\) => \{\n\s*if \(!trustedDesktopSender\(event\)\)/);
  assert.match(read("preload.js"), /const savePdf = \(name\) => ipcRenderer\.invoke\("pdf:save", String\(name\)\);/);
});
