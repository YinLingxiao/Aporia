// 把窗口里正在打印的内容存成 PDF。纸张、页边距和页码由页面自己的打印样式决定。

/** Windows 文件名里不能有的字符换成空格，太长就截短；CON、NUL 这类系统保留名前面加个下划线 */
function pdfFileName(name) {
  const clean = String(name ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80).replace(/[. ]+$/, "");
  return `${/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean) ? "_" : ""}${clean || "页面"}.pdf`;
}

async function savePdf({ fs, path, dialog, window, folder, name }) {
  // 先排好再问存在哪里：选位置的时候，页面已经可以恢复原样
  let data;
  try {
    data = await window.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
  } catch {
    return { saved: false, error: "没有生成出 PDF，请再试一次。" };
  }
  const { canceled, filePath } = await dialog.showSaveDialog(window, {
    title: "导出 PDF",
    defaultPath: path.join(folder, pdfFileName(name)),
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (canceled || !filePath) return { saved: false };
  try {
    await fs.promises.writeFile(filePath, data);
    return { saved: true };
  } catch (error) {
    return { saved: false, error: ["EBUSY", "EPERM", "EACCES"].includes(error.code)
      ? "这个文件正被其他程序打开，或没有写入权限。关掉它或换个位置再试。" : "没有存成功，请换个位置再试一次。" };
  }
}

module.exports = { pdfFileName, savePdf };
