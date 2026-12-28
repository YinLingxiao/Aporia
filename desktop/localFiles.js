// 电脑上的原文件：记住用户上传的文件在哪里；用户在电脑上改过就把新内容同步进资料库；
// AI 改完后，用户点一下才写回原文件，写之前先备份，可以撤销。
//
// 路径只由主进程掌握：来自 preload 从真实 File 对象取到的位置，后端和页面都不接受路径。
// 每次写入前都重新读一遍磁盘上的文件：只有它正好是这份修改经过的某个版本时才覆盖，否则说明用户另外改过，不动它。
// 依赖全部注入，方便不启动 Electron 也能测试。

const { createHash, randomBytes } = require("crypto");

const LINKS_FILE = "local-files.json";
const BACKUP_DIR = "file-backups";
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_LINKS = 1000;
const MAX_BACKUPS = 100;
const MAX_BACKUP_BYTES = 500 * 1024 * 1024;
const KEEP_BACKUPS = 5; // 最近几份再大也留着，保证刚写回的能撤销
const BUSY = new Set(["EBUSY", "EPERM", "EACCES"]);
const RETRY_DELAYS = [120, 300];
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const CHANNELS = ["link", "sync", "status", "write-back", "undo"].map((name) => `local-files:${name}`);

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** request(method, apiPath, body?) → { status, data: Buffer }，由调用方决定怎么连后端。 */
function createLocalFiles({ fs, path, dir, request, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = () => {} }) {
  const file = path.join(dir, LINKS_FILE);
  const backups = path.join(dir, BACKUP_DIR);
  let store = null;
  let queue = Promise.resolve();

  // 一次只做一件：连点两下、同步和写回撞在一起时，不会各读各写
  const serial = (work) => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };

  function load() {
    if (store) return store;
    store = { links: {}, writes: {} };
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (saved && typeof saved === "object") store = { links: { ...saved.links }, writes: { ...saved.writes } };
    } catch { /* 第一次使用，或记录损坏：重新开始，不影响用户的文件 */ }
    return store;
  }

  async function save() {
    const temporary = `${file}.tmp`;
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(temporary, JSON.stringify({ version: 1, ...load() }), "utf8");
    await fs.promises.rename(temporary, file);
  }

  async function json(method, apiPath, body) {
    const response = await request(method, apiPath, body);
    if (response.status < 200 || response.status >= 300) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return JSON.parse(response.data.toString("utf8"));
  }

  async function read(target) {
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) throw Object.assign(new Error("不是文件"), { code: "ENOENT" });
    if (stat.size > MAX_FILE_BYTES) throw new Error("文件超过 100 MB");
    const data = await fs.promises.readFile(target);
    return { data, sha: sha256(data), size: stat.size, mtimeMs: stat.mtimeMs };
  }

  const remember = (link, seen) => Object.assign(link, { sha256: seen.sha, size: seen.size, mtimeMs: seen.mtimeMs });

  function link(target, materialId) {
    return serial(async () => {
      if (typeof target !== "string" || !path.isAbsolute(target) || !ID.test(materialId)) return false;
      const real = await fs.promises.realpath(target);
      const seen = await read(real);
      // 上传期间文件又变了，或对不上号：不建立联系，免得以后写错文件
      const { sha256: uploaded } = await json("GET", `/api/materials/${materialId}/version`);
      if (uploaded !== seen.sha) return false;
      const { links } = load();
      delete links[materialId]; // 重新插到最后，超出数量时先丢最早的
      links[materialId] = remember({ path: real }, seen);
      for (const id of Object.keys(links).slice(0, Math.max(0, Object.keys(links).length - MAX_LINKS))) delete links[id];
      await save();
      return true;
    });
  }

  /** 原文件变了就把新内容送进资料库。读不到（移走、U 盘拔了、正在保存）时保持原样。 */
  async function refresh(materialId) {
    const known = load().links[materialId];
    if (!known) return false;
    try {
      const stat = await fs.promises.stat(known.path);
      if (stat.size === known.size && stat.mtimeMs === known.mtimeMs) return false;
      const seen = await read(known.path);
      if (seen.sha !== known.sha256) {
        const response = await request("PUT", `/api/materials/${materialId}/content`, seen.data);
        if (response.status === 404) { // 资料已经从资料库删掉
          delete load().links[materialId];
          await save();
          return false;
        }
        if (response.status < 200 || response.status >= 300) return false;
      }
      const changed = seen.sha !== known.sha256;
      remember(known, seen);
      await save();
      return changed;
    } catch (error) {
      log("[Aporia] 同步原文件失败", error.code || error.message);
      return false;
    }
  }

  function sync(materialIds) {
    return serial(async () => {
      const updated = [];
      for (const id of new Set(materialIds)) if (ID.test(id) && await refresh(id)) updated.push(id);
      return updated;
    });
  }

  /** 这份修改对应的原文件和它现在的状态 */
  async function inspect(fileId) {
    let origin;
    try {
      origin = await json("GET", `/api/files/${fileId}/origin`);
    } catch (error) {
      if (error.status === 404) return { state: "none" };
      throw error;
    }
    const known = load().links[origin.root_id];
    // 会丢内容的表格、改成了别的格式：都不能盖掉原文件
    if (!known || origin.lost.length || path.extname(known.path).toLowerCase() !== path.extname(origin.name).toLowerCase()) return { state: "none" };
    const base = { origin, path: known.path };
    let current;
    try {
      current = await read(known.path);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return { ...base, state: "missing" };
      if (BUSY.has(error.code)) return { ...base, state: "busy" };
      throw error;
    }
    if (current.sha === origin.sha256) return { ...base, current, state: "written" };
    if (origin.lineage.includes(current.sha)) return { ...base, current, state: "ready" };
    // 现在的内容是在这一版基础上接着改、已经写回的：没有东西会丢，只是这一版过时了
    const newer = Object.values(load().writes).some((record) => record.afterSha === current.sha && record.lineage?.includes(origin.sha256));
    return { ...base, current, state: newer ? "superseded" : "changed" };
  }

  function view(found) {
    const record = found.state === "written" ? load().writes[found.fileId] : null;
    return {
      state: found.state,
      ...(found.path && { path: found.path }),
      ...(found.state === "written" && { undoable: Boolean(record && record.afterSha === found.current.sha && fs.existsSync(path.join(backups, record.backup))) }),
    };
  }

  async function look(fileId) {
    return { ...(await inspect(fileId)), fileId };
  }

  /** 同目录写临时文件再改名：任何一步失败，原文件都还是原来的样子。 */
  async function replace(target, data, expected) {
    const temporary = path.join(path.dirname(target), `.aporia-${randomBytes(6).toString("hex")}.tmp`);
    try {
      const handle = await fs.promises.open(temporary, "wx");
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // 准备期间原文件又被保存过：放弃，不盖掉
      const now = await fs.promises.stat(target);
      if (now.size !== expected.size || now.mtimeMs !== expected.mtimeMs) return "changed";
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.promises.rename(temporary, target);
          break;
        } catch (error) {
          // 杀毒软件扫描会短暂占用，稍等再试；一直占着就是被别的程序打开了
          if (!BUSY.has(error.code) || attempt >= RETRY_DELAYS.length) throw error;
          await wait(RETRY_DELAYS[attempt]);
        }
      }
      if ((await read(target)).sha !== sha256(data)) throw new Error("写入后核对不一致");
      return "written";
    } finally {
      await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async function attempt(work) {
    try {
      return await work();
    } catch (error) {
      log("[Aporia] 写入原文件失败", error.code || error.message);
      return { state: error.code === "ENOENT" ? "missing" : BUSY.has(error.code) ? "busy" : "failed" };
    }
  }

  async function trimBackups() {
    const { writes } = load();
    const entries = Object.entries(writes).sort(([, a], [, b]) => b.at - a.at);
    let total = 0;
    for (const [index, [id, record]] of entries.entries()) {
      total += record.size;
      if (index < KEEP_BACKUPS || (index < MAX_BACKUPS && total <= MAX_BACKUP_BYTES)) continue;
      await fs.promises.rm(path.join(backups, record.backup), { force: true }).catch(() => undefined);
      delete writes[id];
    }
  }

  function writeBack(fileId) {
    return serial(() => attempt(async () => {
      const found = await look(fileId);
      if (found.state !== "ready") return view(found);
      const response = await request("GET", `/api/files/${fileId}/download`);
      if (response.status !== 200 || sha256(response.data) !== found.origin.sha256) throw new Error("取不到修改后的文件");
      const { writes } = load();
      const backup = `${fileId}-${found.current.sha.slice(0, 12)}${path.extname(found.path)}`;
      await fs.promises.mkdir(backups, { recursive: true });
      await fs.promises.writeFile(path.join(backups, backup), found.current.data);
      writes[fileId] = {
        backup, path: found.path, materialId: found.origin.root_id, size: found.current.size,
        beforeSha: found.current.sha, afterSha: found.origin.sha256, lineage: found.origin.lineage, at: Date.now(),
      };
      await save(); // 先记下备份再动原文件：中途断电也找得回来
      const result = await replace(found.path, response.data, found.current);
      if (result !== "written") return { state: result, path: found.path };
      await refresh(found.origin.root_id);
      await trimBackups();
      await save();
      return view(await look(fileId));
    }));
  }

  function undo(fileId) {
    return serial(() => attempt(async () => {
      const found = await look(fileId);
      if (found.state !== "written") return view(found);
      const record = load().writes[fileId];
      if (!record || record.path !== found.path) return view(found);
      const data = await fs.promises.readFile(path.join(backups, record.backup));
      if (sha256(data) !== record.beforeSha) throw new Error("备份已损坏");
      const result = await replace(found.path, data, found.current);
      if (result !== "written") return { state: result, path: found.path };
      delete load().writes[fileId];
      await save();
      await fs.promises.rm(path.join(backups, record.backup), { force: true }).catch(() => undefined);
      await refresh(found.origin.root_id);
      return view(await look(fileId));
    }));
  }

  const status = (fileId) => serial(() => attempt(async () => {
    const found = await look(fileId);
    // 卡片会建议「让 AI 在最新的版本上再改一次」：先把新内容读进资料库，支线里引用主对话的文件也照样生效
    if (found.state === "changed") await refresh(found.origin.root_id);
    return view(found);
  }));

  function register(ipcMain, isTrustedSender) {
    const ids = (value) => {
      if (!Array.isArray(value) || value.length > 200 || !value.every((id) => typeof id === "string")) throw new Error("文件请求无效。");
      return value;
    };
    const one = (value) => {
      if (typeof value !== "string" || !ID.test(value)) throw new Error("文件请求无效。");
      return value;
    };
    const handlers = [
      (target, materialId) => link(target, one(materialId)).catch(() => false),
      (materialIds) => sync(ids(materialIds)),
      (fileId) => status(one(fileId)),
      (fileId) => writeBack(one(fileId)),
      (fileId) => undo(one(fileId)),
    ];
    CHANNELS.forEach((channel, index) => {
      ipcMain.handle(channel, (event, ...args) => {
        if (!isTrustedSender(event)) throw new Error("不允许此页面操作文件。");
        return handlers[index](...args);
      });
    });
  }

  return { link, sync, status, writeBack, undo, register };
}

module.exports = { createLocalFiles, CHANNELS, LINKS_FILE, BACKUP_DIR };
