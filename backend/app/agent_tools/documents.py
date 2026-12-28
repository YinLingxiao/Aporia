"""create_document / edit_document / read_document：让 AI 直接给学生一份可下载的 Word、PPT、Excel、PDF。"""

import asyncio
import hashlib
import json
import re
import time

from app.agent_tools.guard import ToolError
from app.services import office_writers as writers
from app.services.text_writers import edit_text
from app.services.file_store import safe_filename, public

MAX_CONTENT = 120_000
MAX_OPERATIONS = 50
PICTURE_WAIT_SECONDS = 120
MAX_CHANGES = 60
CHANGE_TEXT = 2000
TEXT_KINDS = {"txt", "md", "csv"}
KINDS = ("docx", "pptx", "xlsx", "pdf", "md")
NAMES = {"create_document", "edit_document", "read_document"}

DEFINITIONS = [
    {
        "type": "function",
        "function": {
            "name": "create_document",
            "description": (
                "生成一份学生可以直接下载的文件：Word(.docx)、PPT(.pptx)、Excel(.xlsx)、PDF(.pdf) 或 Markdown(.md)。"
                "学生点名要某种格式（「做成 PPT」「给我一份 Word」「导出成 PDF」），或要一份交出去的文档、报告时使用；"
                "自己反复看的提纲、清单、计划和笔记写成页面更合适。不要把全文贴在聊天里。内容用 Markdown 写：# 一级标题、## 二级标题、- 列表、1. 编号、"
                "| 表格 |、```代码块```、> 引用、**加粗**。"
                "pptx：每个 `## 页标题` 是一页，页内用 - 列表写要点（每页 3~6 条，短句），`备注：` 开头的段落是演讲者备注，`# 标题` 是整份演示的标题。"
                "xlsx：每个 `## 工作表名` 后面跟一张 Markdown 表格，第一行是表头；以 = 开头的单元格是公式，如 =SUM(B2:B9)。"
                "文件生成后学生在对话里就能下载，回复里只需用一两句话说明做了什么，不要再把全文重复一遍。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": list(KINDS)},
                    "filename": {"type": "string", "description": "文件名，不含扩展名也可以，如「栈与队列复习提纲」"},
                    "content": {"type": "string", "description": "Markdown 正文"},
                    "subtitle": {"type": "string", "description": "仅 pptx：封面副标题，如课程名和日期"},
                },
                "required": ["kind", "filename", "content"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit_document",
            "description": (
                "在学生上传的文件或你之前生成的文件上做修改，得到一份改好的新文件。支持 .docx / .pptx / .xlsx、文本、Markdown、CSV 和代码文件"
                "（旧版 .doc/.ppt/.xls 和 PDF 不能原地修改，改用 create_document 生成新文件）。"
                "学生电脑上的原文件不会自动变：对话里会出现改动卡片，由学生自己下载，或在桌面端点「写回原文件」。不要说已经改好了原文件。"
                "file_id 是附件或生成文件的 id；接着上一次修改继续改时，用上一次得到的 file_id。"
                "修改前如果不确定原文，先用 read_document 读一遍，find 必须与原文逐字一致。"
                "operations 按顺序执行。docx：{op:'replace',find,replace,all?} / {op:'append',markdown} / {op:'insert_after',after,markdown} / {op:'delete',find}（删除包含 find 的段落）。"
                "pptx：{op:'replace',find,replace} / {op:'append_slides',markdown} / {op:'delete_slide',slide} / {op:'set_notes',slide,text}。"
                "xlsx：{op:'set_cell',sheet?,cell,value} / {op:'append_rows',sheet?,rows} / {op:'replace',find,replace}。"
                "文本和代码：{op:'replace',find,replace,all?}（find 要能唯一定位，注意缩进）/ {op:'insert_after',after,text}（插在那一行之后）/ {op:'append',text} / {op:'delete',find}。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "file_id": {"type": "string"},
                    "operations": {"type": "array", "items": {"type": "object"}},
                    "filename": {"type": "string", "description": "另存的文件名；不填则在原名后加「（修改版）」"},
                },
                "required": ["file_id", "operations"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_document",
            "description": "读取学生上传的文件或你生成的文件的文字内容（按页/幻灯片/工作表分段，带页码），用来在修改前核对原文，或对长文件按页继续读。",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_id": {"type": "string"},
                    "start": {"type": "integer", "description": "从第几页/张/个表开始，1 起算，默认 1"},
                    "limit": {"type": "integer", "description": "最多读几页，默认 5，最大 20"},
                    "wait_for_pictures": {"type": "boolean", "description": "刚上传的文件图片还在后台识别时，设为 true 会等识别完再返回；只需要文字时不要设"},
                },
                "required": ["file_id"],
                "additionalProperties": False,
            },
        },
    },
]

_EXTENSION = re.compile(r"\.([a-z0-9]+)$", re.I)


def _require(ctx):
    files = getattr(ctx, "files", None)
    if files is None:
        raise ToolError("当前环境不能生成文件。")
    return files


def _emit(ctx, record: dict) -> None:
    getattr(ctx, "generated", []).append(public(record))
    if getattr(ctx, "on_file", None):
        ctx.on_file(public(record))


def _size_text(size: int) -> str:
    return f"{size / 1024:.0f} KB" if size >= 1024 else f"{size} B"


def create_document(arguments: dict, ctx) -> str:
    files = _require(ctx)
    kind = str(arguments.get("kind") or "").lower().lstrip(".")
    content = str(arguments.get("content") or "")
    if kind not in KINDS:
        raise ToolError(f"kind 只能是 {' / '.join(KINDS)}。")
    if not content.strip():
        raise ToolError("content 是空的：请把文档的完整 Markdown 内容放进来。")
    if len(content) > MAX_CONTENT:
        raise ToolError("内容太长，请拆成几份文件，或精简后再生成。")
    title = str(arguments.get("filename") or "").strip() or "文档"
    title_text = _EXTENSION.sub("", title).strip() or "文档"
    try:
        if kind == "md":
            data = content.encode("utf-8")
        elif kind == "pptx":
            data = writers.build_pptx(title_text, content, str(arguments.get("subtitle") or ""))
        else:
            data = writers.BUILDERS[kind](title_text, content)
    except writers.DocumentError as exc:
        raise ToolError(str(exc)) from exc
    except Exception as exc:  # 排版库对畸形输入可能抛各种异常，不要让整轮回复失败
        raise ToolError(f"生成 {kind} 失败：{exc}。请检查 Markdown 格式后重试。") from exc
    record = files.save_generated(ctx.student_id, ctx.conversation_id, safe_filename(title_text, kind), kind, data)
    _emit(ctx, record)
    return (f"已生成「{record['name']}」（{_size_text(record['size'])}），file_id={record['id']}。"
            "学生可以在对话里直接下载；如需再改，用 edit_document 或重新生成。")


def _resolve(files, ctx, file_id: str):
    found = files.get(str(file_id or ""), ctx.student_id)
    if found is None:
        raise ToolError("找不到这个文件（id 不对，或不属于当前学生）。")
    return found


def edit_document(arguments: dict, ctx) -> str:
    files = _require(ctx)
    operations = arguments.get("operations")
    if not isinstance(operations, list) or not operations or not all(isinstance(item, dict) for item in operations):
        raise ToolError("operations 必须是非空的操作数组。")
    if len(operations) > MAX_OPERATIONS:
        raise ToolError(f"一次最多 {MAX_OPERATIONS} 项操作。")
    record, data = _resolve(files, ctx, arguments.get("file_id"))
    name, kind = record["name"], record["kind"]
    if re.search(r"\.(doc|ppt|xls)$", name, re.I):
        raise ToolError("旧版 Office 文件（.doc / .ppt / .xls）不能原地修改；请用 read_document 读出内容，再用 create_document 生成新文件。")
    editor = edit_text if kind in TEXT_KINDS else writers.EDITORS.get(kind)
    if editor is None:
        raise ToolError("PDF 不能原地修改；请用 read_document 读出内容，再用 create_document 生成修改后的新文件。")
    operations = [dict(operation) for operation in operations]
    try:
        edited, log = editor(data, operations)
    except writers.DocumentError as exc:
        raise ToolError(str(exc)) from exc
    except Exception as exc:
        raise ToolError(f"修改失败：{exc}。文件没有被改动。") from exc
    stem = _EXTENSION.sub("", name)
    # 代码文件的类型记作 txt，扩展名要保留原来的
    found = _EXTENSION.search(name)
    extension = found[1].lower() if kind in TEXT_KINDS and found else kind
    title = str(arguments.get("filename") or "").strip() or f"{re.sub(r'（修改版）$', '', stem)}（修改版）"
    title = re.sub(rf"\.{re.escape(extension)}$", "", title, flags=re.I)
    previous = json.loads(record.get("edit_json") or "{}")
    # 改自学生上传的文件（直接改，或在之前改过的版本上接着改）：记下经过的每个版本，写回时据此判断会不会盖掉别的修改
    root_id = record["id"] if record["origin"] == "upload" else record.get("root_id")
    edit = None
    if root_id:
        lost = list(dict.fromkeys([*previous.get("lost", []), *(writers.lost_parts(data, edited) if kind == "xlsx" else [])]))
        edit = {"lineage": [*previous.get("lineage", []), hashlib.sha256(data).hexdigest()],
                "sha256": hashlib.sha256(edited).hexdigest(), "lost": lost,
                "changes": [*previous.get("changes", []), *_changes(operations, log)][:MAX_CHANGES],
                # 卡片上只列得下一部分时，要说清楚一共改了几处
                "change_count": previous.get("change_count", 0) + len(log)}
    saved = files.save_generated(ctx.student_id, ctx.conversation_id, safe_filename(title, extension), kind, edited,
                                 source_id=record["id"], root_id=root_id, edit=edit)
    _emit(ctx, saved)
    done = f"已改好，得到新文件「{saved['name']}」，file_id={saved['id']}。做了：" + "；".join(log) + "。"
    if edit and edit["lost"]:
        return (done + f"原表里的{'、'.join(edit['lost'])}没能完整保留，所以不能写回原文件，只能下载后对照使用：要如实告诉学生。")
    if root_id:
        done += "学生电脑上的原文件还没有变，对话里已经显示改动卡片，由学生决定下载或写回原文件。"
    return done + "还要接着改就用这个新的 file_id。"


def _changes(operations: list[dict], log: list[str]) -> list[dict]:
    """改动卡片上的对照：每项操作一条，改前 / 改后各取一小段。"""
    def short(value) -> str:
        text = "" if value is None else str(value)
        return text[:CHANGE_TEXT] + ("…" if len(text) > CHANGE_TEXT else "")

    result = []
    for operation, label in zip(operations, log):
        kind = operation.get("op")
        before = after = ""
        if kind == "replace":
            before, after = operation.get("find"), operation.get("replace")
        elif kind == "delete":
            before = operation.get("before") or operation.get("find")
        elif kind == "delete_slide":
            before = operation.get("before")
        elif kind in ("set_cell", "set_notes"):
            before, after = operation.get("before"), operation.get("value") if kind == "set_cell" else operation.get("text")
        elif kind == "append_rows":
            after = "\n".join(" | ".join(str(cell) for cell in row) for row in operation.get("rows") or [])
        else:
            after = operation.get("markdown") or operation.get("text") or ""
        result.append({"label": label, "before": short(before), "after": short(after)})
    return result


def read_document(arguments: dict, ctx) -> str:
    from app.services.materials import PENDING_PICTURES, ScannedPdfError, extract_document, with_recognized
    from app.services.office_readers import Reading

    files = _require(ctx)
    record, data = _resolve(files, ctx, arguments.get("file_id"))
    library = getattr(ctx, "library", None)
    recognized, stored_notes = library.recognized_text(record["id"], ctx.student_id) if library is not None else ({}, [])
    try:
        _, reading = extract_document(record["name"], data, allow_empty=bool(recognized))
    except ScannedPdfError as exc:
        if not recognized:
            raise ToolError(f"这个文件读不出文字：{exc.detail}") from exc
        reading = Reading([], [])
    except Exception as exc:
        raise ToolError(f"这个文件读不出文字：{getattr(exc, 'detail', exc)}") from exc
    reading = with_recognized(reading, recognized, stored_notes)
    if library is not None and library.recognizing(record["id"], ctx.student_id):
        reading = Reading(reading.pages, [PENDING_PICTURES + "需要图片里的内容时，把 wait_for_pictures 设为 true 再读一次。"])
    pages = reading.pages
    start = max(1, int(arguments.get("start") or 1))
    limit = min(max(1, int(arguments.get("limit") or 5)), 20)
    chunk = pages[start - 1:start - 1 + limit]
    if not chunk:
        raise ToolError(f"没有第 {start} 页（共 {len(pages)} 页/张/个表）。")
    body = "\n\n".join(f"【第 {start + index} 页】\n{text}" for index, (_, text) in enumerate(chunk))
    note = f"\n\n（共 {len(pages)} 页/张/个表，已读第 {start}–{start + len(chunk) - 1}。）"
    if reading.notes:
        note += "\n没读到的内容：" + "；".join(reading.notes)
    return body + note


async def wait_for_pictures(arguments: dict, ctx) -> None:
    """模型要用图片里的内容而图片还在识别：等它识别完，最多等 PICTURE_WAIT_SECONDS。"""
    library = getattr(ctx, "library", None)
    if library is None or arguments.get("wait_for_pictures") is not True:
        return
    deadline = time.monotonic() + PICTURE_WAIT_SECONDS
    while time.monotonic() < deadline and await asyncio.to_thread(
            library.recognizing, str(arguments.get("file_id") or ""), ctx.student_id):
        await asyncio.sleep(0.5)


def run(name: str, arguments: dict, ctx) -> str:
    handler = {"create_document": create_document, "edit_document": edit_document, "read_document": read_document}[name]
    return handler(arguments, ctx)
