"""create_page / edit_page / read_page：把要反复看的长内容写成页面，并在上面接着改。"""

from app.agent_tools.guard import ToolError
from app.chat.pages import PageError, clean_title, edit_markdown, excerpt

CREATE_PAGE, EDIT_PAGE, READ_PAGE = "create_page", "edit_page", "read_page"
NAMES = {CREATE_PAGE, EDIT_PAGE, READ_PAGE}
MAX_OPERATIONS = 30
READ_CHARS = 7000

DEFINITIONS = [
    {
        "type": "function",
        "function": {
            "name": CREATE_PAGE,
            "description": (
                "写成一页：对方能单独打开、反复看、接着让你改的内容，比如复习提纲、背诵清单、学习计划、对比整理、一份完整的笔记。"
                "几句话说得清的直接说，不用做成页面；对方点名要 Word / PDF / PPT / Excel，或要交出去的文件，用能生成文件的工具，没有就写成页面再请对方导出。"
                "content 用 Markdown，不写总标题：## 分块，- 或 1. 列表，| 表格 |，$公式$，> 是重点框（只放最要紧的一两处）。"
                "要记要背的内容一条一行，别用分号挤成一长段；同一件事只写一遍。需要图示时可以嵌一段 ```knowgap-visual。"
                "页面里不写 [资料N] 这类编号，出处写成“讲义第 3 页”。"
                "写起来要一会儿，调用前先用一句话告诉对方你在做什么。"
                "写好后会显示成卡片，点开就能看，右上角能导出 PDF 和 Word：这时只补一两句最要紧的，不重复正文，也不用再报一遍“已经做好”。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "页面标题，20 字以内"},
                    "content": {"type": "string", "description": "Markdown 正文"},
                },
                "required": ["title", "content"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": EDIT_PAGE,
            "description": (
                "改一页已有的内容，只动对方说到的地方。直接调用，调用前别说已经改好；改好后页面当场更新，对方可以退回上一版。"
                "operations 按顺序执行，有一项不成立就整批不改："
                "{op:'section',heading,markdown}（重写这个小标题下面的内容，标题本身保留）/ {op:'replace',find,replace,all?} / "
                "{op:'insert_after',after,markdown}（插在 after 所在那一行后面）/ {op:'append',markdown}（加在最后）/ {op:'delete',find}。"
                "find 和 after 要和页面原文逐字一致，不确定就先读一遍。整页都要重写时不传 operations，改传 content。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "page_id": {"type": "string"},
                    "operations": {"type": "array", "items": {"type": "object"}},
                    "content": {"type": "string", "description": "整页重写时的完整 Markdown 正文"},
                    "title": {"type": "string", "description": "要改标题时才填"},
                },
                "required": ["page_id"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": READ_PAGE,
            "description": "读一页现在的正文。修改前不确定原文，或对方问到页面里写了什么时用；长页面按行接着读。",
            "parameters": {
                "type": "object",
                "properties": {
                    "page_id": {"type": "string"},
                    "start_line": {"type": "integer", "description": "从第几行开始，1 起算，默认 1"},
                },
                "required": ["page_id"],
                "additionalProperties": False,
            },
        },
    },
]


def _store(ctx):
    pages = getattr(ctx, "pages", None)
    if pages is None:
        raise ToolError("当前环境不能写页面。")
    return pages


def _find(ctx, page_id) -> dict:
    """只能碰这段对话、同一个学习空间的，或对方正开着的页面。"""
    page = _store(ctx).get(str(page_id or ""), ctx.student_id)
    if page is None or not (
        page["id"] == getattr(ctx, "open_page_id", None)
        or page["conversation_id"] == ctx.conversation_id
        or page["subject_id"] == getattr(ctx, "subject_id", None)
    ):
        raise ToolError("找不到这一页（id 不对、已经删除，或不属于这里）。")
    return page


def _emit(ctx, page: dict, action: str, changes: int = 0) -> None:
    if getattr(ctx, "on_page", None):
        ctx.on_page({"id": page["id"], "title": page["title"], "action": action, "changes": changes,
                     "excerpt": excerpt(page["content"])})


def create_page(arguments: dict, ctx) -> str:
    try:
        page = _store(ctx).create(
            ctx.student_id, arguments.get("title"), arguments.get("content"), conversation_id=ctx.conversation_id,
            subject_id=getattr(ctx, "subject_id", None), message_id=getattr(ctx, "assistant_message_id", None))
    except PageError as exc:
        raise ToolError(str(exc)) from exc
    _emit(ctx, page, "created")
    return f"已写好页面「{page['title']}」，page_id={page['id']}，卡片已经显示在回复下面。接着改用 edit_page。"


def edit_page(arguments: dict, ctx) -> str:
    page = _find(ctx, arguments.get("page_id"))
    operations, content = arguments.get("operations") or [], arguments.get("content")
    title = clean_title(arguments.get("title"))
    if not isinstance(operations, list) or not all(isinstance(item, dict) for item in operations):
        raise ToolError("operations 必须是操作数组。")
    if len(operations) > MAX_OPERATIONS:
        raise ToolError(f"一次最多 {MAX_OPERATIONS} 项操作；改动这么多就整页重写，传 content。")
    if operations and content:
        raise ToolError("operations 和 content 只能传一个。")
    try:
        if operations:
            text, log = edit_markdown(page["content"], operations)
        elif content:
            text, log = str(content), ["重写整页"]
        elif title:
            text, log = page["content"], []
        else:
            raise PageError("没有要改的内容：传 operations，或整页重写时传 content。")
        if title and title != page["title"]:
            log.append(f"标题改为「{title[:20]}」")
        if text == page["content"] and (not title or title == page["title"]):
            return "页面已经是这样了，没有改动。"
        saved = _store(ctx).save(page["id"], ctx.student_id, text, title=title or None, note="；".join(log),
                                 message_id=getattr(ctx, "assistant_message_id", None), base_seq=page["seq"])
    except (PageError, LookupError) as exc:
        raise ToolError(str(exc)) from exc
    _emit(ctx, saved, "edited", len(log))
    return f"已改好「{saved['title']}」：{'；'.join(log)}。对方已经看到新内容，回复里说清改了什么就行。"


def read_page(arguments: dict, ctx) -> str:
    page = _find(ctx, arguments.get("page_id"))
    lines = page["content"].split("\n")
    try:
        start = max(1, int(arguments.get("start_line") or 1))
    except (TypeError, ValueError):
        raise ToolError("start_line 要是行号。") from None
    if start > len(lines):
        raise ToolError(f"没有第 {start} 行（共 {len(lines)} 行）。")
    chunk, size = [], 0
    for line in lines[start - 1:]:
        if chunk and size + len(line) > READ_CHARS:
            break
        chunk.append(line)
        size += len(line) + 1
    end = start + len(chunk) - 1
    more = "" if end >= len(lines) else f"没读完，接着读传 start_line={end + 1}。"
    return f"页面「{page['title']}」，第 {start}–{end} 行（共 {len(lines)} 行）。{more}\n\n" + "\n".join(chunk)


def run(name: str, arguments: dict, ctx) -> str:
    return {CREATE_PAGE: create_page, EDIT_PAGE: edit_page, READ_PAGE: read_page}[name](arguments, ctx)
