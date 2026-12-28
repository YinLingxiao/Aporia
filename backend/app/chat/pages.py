"""页面：AI 写给学生反复看、接着改的长内容（提纲、计划、清单……）。

正文是 Markdown。每次修改存成新的一版，`current_seq` 指着正在用的那一版：退回只移动它，
在旧版上再改时，后面那几版才丢掉（和编辑器的撤销一样）。
"""

import re
import sqlite3

from app.memory.store import new_id, now

MAX_TITLE = 80
MAX_CONTENT = 60_000
MAX_VERSIONS = 50
EXCERPT = 700
_WIDGET = re.compile(r"^```knowgap-[a-z]+[^\n]*\n.*?(?:^```\s*$|\Z)", re.M | re.S)
_HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
_LIST_ITEM = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s")
_TABLE_ROW = re.compile(r"^\s*\|")


class PageError(ValueError):
    """修改没法执行，原因写给模型看。"""


def ensure(db: sqlite3.Connection) -> None:
    # 对话删了页面还在（在“资料”里），所以只清空归属
    db.execute("""
        CREATE TABLE IF NOT EXISTS pages (
            id TEXT PRIMARY KEY, student_id TEXT NOT NULL,
            subject_id TEXT REFERENCES subjects(id) ON DELETE SET NULL,
            conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
            title TEXT NOT NULL, current_seq INTEGER NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )
    """)
    db.execute("CREATE INDEX IF NOT EXISTS idx_pages_student ON pages(student_id, updated_at)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_pages_conversation ON pages(conversation_id)")
    db.execute("""
        CREATE TABLE IF NOT EXISTS page_versions (
            page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
            title TEXT NOT NULL, content TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
            message_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (page_id, seq)
        )
    """)
    db.execute("CREATE INDEX IF NOT EXISTS idx_page_versions_message ON page_versions(message_id)")


def rollback_message(db: sqlite3.Connection, message_id: str) -> None:
    """重新生成一条回复前，撤掉旧回复对页面做的事：只由它写成的页面删掉，它改的那几版去掉。

    之后又被别的回复改过的页面不动，免得连带丢掉后来的修改。
    """
    for row in db.execute("SELECT DISTINCT page_id FROM page_versions WHERE message_id = ?", (message_id,)).fetchall():
        versions = db.execute("SELECT seq, message_id FROM page_versions WHERE page_id = ? ORDER BY seq DESC",
                              (row["page_id"],)).fetchall()
        kept = next((item["seq"] for item in versions if item["message_id"] != message_id), None)
        if kept is None:
            db.execute("DELETE FROM pages WHERE id = ?", (row["page_id"],))
        elif versions[0]["message_id"] == message_id:
            db.execute("DELETE FROM page_versions WHERE page_id = ? AND seq > ?", (row["page_id"], kept))
            _point(db, row["page_id"], kept, only_back=True)


def _point(db: sqlite3.Connection, page_id: str, seq: int, *, only_back: bool = False) -> None:
    db.execute(
        "UPDATE pages SET current_seq = ?, updated_at = ?, "
        "title = (SELECT title FROM page_versions WHERE page_id = pages.id AND seq = ?) "
        "WHERE id = ?" + (" AND current_seq > ?" if only_back else ""),
        (seq, now(), seq, page_id, *((seq,) if only_back else ())),
    )


def clean_title(title) -> str:
    return re.sub(r"\s+", " ", str(title or "")).strip().lstrip("# ").strip()[:MAX_TITLE]


def clean_content(title: str, content) -> str:
    """统一换行；开头重复了一遍标题的去掉，页面自己会显示标题。"""
    text = str(content or "").replace("\r\n", "\n").replace("\r", "\n").strip("\n")
    first, _, rest = text.partition("\n")
    match = _HEADING.match(first)
    if match and len(match[1]) == 1 and match[2].strip() == title:
        text = rest.strip("\n")
    return text


def without_widgets(content: str, replacement: str = "") -> str:
    """去掉只能在软件里显示的交互图示，给缩略内容和导出用。"""
    return _WIDGET.sub(lambda _: replacement, content)


def excerpt(content: str, limit: int = EXCERPT) -> str:
    text = without_widgets(content).strip()
    if len(text) <= limit:
        return text
    return text[:limit].rpartition("\n")[0] or text[:limit]


def headings(content: str) -> list[tuple[int, int, str]]:
    """[(行号从 0 起, 级别, 标题)]，跳过代码块里的 #。"""
    found, fenced = [], False
    for index, line in enumerate(content.split("\n")):
        if line.lstrip().startswith("```"):
            fenced = not fenced
        elif not fenced and (match := _HEADING.match(line)):
            found.append((index, len(match[1]), match[2].strip()))
    return found


def _section(text: str, heading: str, body: str) -> str:
    wanted = clean_title(heading)
    sections = headings(text)
    matches = [item for item in sections if item[2] == wanted] or [item for item in sections if wanted and wanted in item[2]]
    if len(matches) != 1:
        names = "、".join(item[2] for item in sections[:20]) or "（没有小标题）"
        raise PageError(f"{'没有找到' if not matches else '有好几个'}叫「{wanted[:30]}」的小标题。现有的小标题：{names}")
    index, level, name = matches[0]
    end = next((line for line, other, _ in sections if line > index and other <= level), None)
    lines = text.split("\n")
    first, _, rest = body.partition("\n")
    again = _HEADING.match(first)
    if again and again[2].strip() == name:
        body = rest
    after = lines[end:] if end is not None else []
    return "\n".join([*lines[:index + 1], "", body.strip("\n"), *(["", *after] if after else [])])


def _join(before: str, added: str, after: str) -> str:
    """接到列表或表格后面的同类内容挨着写，其他的空一行。"""
    def gap(upper: str, lower: str) -> str:
        if not upper or not lower:
            return ""
        last, first = upper.rstrip("\n").rpartition("\n")[2], lower.partition("\n")[0]
        same = any(kind.match(last) and kind.match(first) for kind in (_LIST_ITEM, _TABLE_ROW))
        return "\n" if same else "\n\n"

    before, added, after = before.rstrip("\n"), added.strip("\n"), after.lstrip("\n")
    return before + gap(before, added) + added + gap(added, after) + after


def edit_markdown(text: str, operations: list[dict]) -> tuple[str, list[str]]:
    """按顺序执行修改，返回新正文和每一项做了什么。有一项不成立就整批不改。"""
    log = []
    for number, operation in enumerate(operations, start=1):
        kind = operation.get("op")
        added = str(operation.get("markdown") or operation.get("text") or "").replace("\r\n", "\n")
        anchor = str(operation.get("after" if kind == "insert_after" else "find") or "").replace("\r\n", "\n")
        try:
            if kind in ("replace", "delete", "insert_after"):
                count = text.count(anchor) if anchor.strip() else 0
                if count == 0:
                    raise PageError(f"页面里没有找到「{anchor[:30]}」，要和页面原文逐字一致。")
                if count > 1 and not (kind == "replace" and operation.get("all") is True):
                    raise PageError(f"「{anchor[:30]}」出现了 {count} 次，写长一点以唯一定位。")
            if kind == "replace":
                text = text.replace(anchor, str(operation.get("replace") or "").replace("\r\n", "\n"))
                log.append(f"修改「{anchor.strip()[:20]}」")
            elif kind == "delete":
                start, end = text.index(anchor), text.index(anchor) + len(anchor)
                if (start == 0 or text[start - 1] == "\n") and text[end:end + 1] == "\n":
                    end += 1  # 删掉整行时连换行一起删，列表中间不留空行
                text = text[:start] + text[end:]
                log.append(f"删除「{anchor.strip()[:20]}」")
            elif kind in ("insert_after", "append", "section") and not added.strip():
                raise PageError("要写进去的 markdown 是空的。")
            elif kind == "insert_after":
                line_end = text.find("\n", text.index(anchor) + len(anchor.rstrip("\n")))
                text = _join(text, added, "") if line_end < 0 else _join(text[:line_end], added, text[line_end:])
                log.append(f"在「{anchor.strip()[:20]}」后面补充")
            elif kind == "append":
                text = _join(text, added, "")
                log.append("在末尾补充")
            elif kind == "section":
                text = _section(text, str(operation.get("heading") or ""), added)
                log.append(f"重写「{clean_title(operation.get('heading'))[:20]}」这一节")
            else:
                raise PageError(f"不支持的 op：{kind!r}（可用 section / replace / insert_after / append / delete）。")
        except PageError as exc:
            raise PageError(f"第 {number} 项没有执行，整批都没有改：{exc}") from None
    return text, log


class PageStore:
    def __init__(self, store):
        self.store = store

    @staticmethod
    def _check(title: str, content: str) -> None:
        if not title:
            raise PageError("页面要有标题。")
        if not content.strip():
            raise PageError("页面不能是空的。")
        if len(content) > MAX_CONTENT:
            raise PageError(f"页面最多 {MAX_CONTENT} 字，请精简，或者拆成两页。")

    def create(self, student_id: str, title: str, content: str, *, conversation_id: str | None = None,
               subject_id: str | None = None, message_id: str | None = None) -> dict:
        title = clean_title(title)
        content = clean_content(title, content)
        self._check(title, content)
        page_id, timestamp = new_id("page"), now()
        with self.store.connection() as db:
            db.execute(
                "INSERT INTO pages(id, student_id, subject_id, conversation_id, title, current_seq, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
                (page_id, student_id, subject_id, conversation_id, title, timestamp, timestamp))
            db.execute("INSERT INTO page_versions VALUES (?, 1, ?, ?, '', ?, ?)",
                       (page_id, title, content, message_id, timestamp))
        return self.get(page_id, student_id)

    def save(self, page_id: str, student_id: str, content: str, *, title: str | None = None, note: str = "",
             message_id: str | None = None, base_seq: int | None = None) -> dict:
        """在当前版本上存一版新的。base_seq 是改的时候看到的那一版，中途换了版本就不能盖上去。"""
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            page = db.execute("SELECT * FROM pages WHERE id = ? AND student_id = ?", (page_id, student_id)).fetchone()
            if page is None:
                raise LookupError("页面不存在或已删除。")
            if base_seq is not None and page["current_seq"] != base_seq:
                raise PageError("页面刚刚被换到了另一版，请重新读一遍再改。")
            title = clean_title(title) or page["title"]
            content = clean_content(title, content)
            self._check(title, content)
            seq = page["current_seq"] + 1
            db.execute("DELETE FROM page_versions WHERE page_id = ? AND seq >= ?", (page_id, seq))
            db.execute("INSERT INTO page_versions VALUES (?, ?, ?, ?, ?, ?, ?)",
                       (page_id, seq, title, content, note[:200], message_id, now()))
            db.execute("DELETE FROM page_versions WHERE page_id = ? AND seq <= ?", (page_id, seq - MAX_VERSIONS))
            _point(db, page_id, seq)
        return self.get(page_id, student_id)

    def use_version(self, page_id: str, student_id: str, seq: int) -> dict | None:
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM page_versions v JOIN pages p ON p.id = v.page_id "
                              "WHERE p.id = ? AND p.student_id = ? AND v.seq = ?", (page_id, student_id, seq)).fetchone():
                return None
            _point(db, page_id, seq)
        return self.get(page_id, student_id)

    def get(self, page_id: str | None, student_id: str, seq: int | None = None) -> dict | None:
        if not page_id:
            return None
        with self.store.connection() as db:
            row = db.execute(
                "SELECT p.id, p.subject_id, p.conversation_id, p.current_seq, p.created_at, p.updated_at, "
                "v.seq, v.title, v.content FROM pages p JOIN page_versions v ON v.page_id = p.id "
                "AND v.seq = COALESCE(?, p.current_seq) WHERE p.id = ? AND p.student_id = ?",
                (seq, page_id, student_id)).fetchone()
        return dict(row) if row else None

    def versions(self, page_id: str) -> list[dict]:
        with self.store.connection() as db:
            return [dict(row) for row in db.execute(
                "SELECT seq, note, message_id, created_at FROM page_versions WHERE page_id = ? ORDER BY seq DESC", (page_id,))]

    def listing(self, student_id: str) -> list[dict]:
        with self.store.connection() as db:
            rows = db.execute(
                "SELECT p.id, p.subject_id, p.conversation_id, p.title, p.current_seq AS seq, p.created_at, p.updated_at, v.content "
                "FROM pages p JOIN page_versions v ON v.page_id = p.id AND v.seq = p.current_seq "
                "WHERE p.student_id = ? ORDER BY p.updated_at DESC", (student_id,)).fetchall()
        return [{**{key: row[key] for key in row.keys() if key != "content"}, "excerpt": excerpt(row["content"])} for row in rows]

    def nearby(self, student_id: str, conversation_id: str, subject_id: str | None, limit: int = 8) -> list[dict]:
        """这段对话能接着改的页面：自己的在前，然后是同一个学习空间（或都在空间外）的。"""
        with self.store.connection() as db:
            rows = db.execute(
                "SELECT id, title, conversation_id = ? AS here, updated_at FROM pages "
                "WHERE student_id = ? AND (conversation_id = ? OR subject_id IS ?) "
                "ORDER BY COALESCE(conversation_id = ?, 0) DESC, updated_at DESC LIMIT ?",
                (conversation_id, student_id, conversation_id, subject_id, conversation_id, limit)).fetchall()
        return [{"id": row["id"], "title": row["title"], "from_this_conversation": bool(row["here"]),
                 "updated_at": row["updated_at"]} for row in rows]

    def rename(self, page_id: str, student_id: str, title: str) -> dict | None:
        title = clean_title(title)
        if not title:
            raise PageError("页面要有标题。")
        with self.store.connection() as db:
            changed = db.execute("UPDATE pages SET title = ? WHERE id = ? AND student_id = ?",
                                 (title, page_id, student_id)).rowcount
            if changed:
                # 用户起的名字对每一版都算数，退回内容时不会连名字一起变回去
                db.execute("UPDATE page_versions SET title = ? WHERE page_id = ?", (title, page_id))
        return self.get(page_id, student_id) if changed else None

    def delete(self, page_id: str, student_id: str) -> bool:
        with self.store.connection() as db:
            return db.execute("DELETE FROM pages WHERE id = ? AND student_id = ?", (page_id, student_id)).rowcount == 1

    def attach(self, page_id: str, student_id: str, conversation_id: str) -> None:
        with self.store.connection() as db:
            db.execute("UPDATE pages SET conversation_id = ? WHERE id = ? AND student_id = ?",
                       (conversation_id, page_id, student_id))
