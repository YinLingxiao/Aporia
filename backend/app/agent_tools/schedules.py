"""助理建、查、改定时任务。删除留给用户自己在侧栏做。"""

import json
from datetime import datetime

from app.agent_tools import web_search
from app.agent_tools.guard import ToolError
from app.chat.schedules import ScheduleError, ScheduleStore, when_text

LIST_TOOL = "schedule_list"
CREATE_TOOL = "schedule_create"
UPDATE_TOOL = "schedule_update"
NAMES = {LIST_TOOL, CREATE_TOOL, UPDATE_TOOL}

_FIELDS = {
    "title": {"type": "string", "description": "短名字，10 个字以内，如「早上看今天」"},
    "task": {"type": "string", "description": "到点要你做什么，写成一句能单独看懂的话；对方提的条件（只看哪门课、没有逾期就别说）都写进去。几点、星期几由时间字段决定，这里不写"},
    "repeat": {"type": "string", "enum": ["once", "daily", "weekly"], "description": "只一次、每天、每周哪几天"},
    "time": {"type": "string", "description": "几点，本地时间 HH:MM"},
    "date": {"type": "string", "description": "once 才填：哪一天，YYYY-MM-DD，按 turn_context.now 推算"},
    "weekdays": {"type": "array", "items": {"type": "integer", "minimum": 1, "maximum": 7},
                 "description": "weekly 才填：1 是周一，7 是周日"},
}


def _definition(name: str, description: str, properties: dict, required: list[str]) -> dict:
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {
        "type": "object", "properties": properties, "required": required, "additionalProperties": False}}}


DEFINITIONS = [
    _definition(LIST_TOOL, "看对方现有的定时任务：什么时候跑、做什么、上次跑得怎样。改之前先看，也用来避免重复建。", {}, []),
    _definition(CREATE_TOOL, (
        "建一个定时任务：到了时间由你自己在后台看一遍、说几句。对方明确要你定期或到某个时间替他看、查、总结时才建，"
        "没说几点先问。到点时你只能看和说，不能改日程、写页面。只是提醒对方自己做某件事，用 agenda_add 加提醒。"
        "到点看完没什么可说，你可以整轮不出声，对方什么也收不到：对方说“没事别吵我”，task 里就写“没有要紧的就不出声”，别写成回一句“没什么事”。"
    ), _FIELDS, ["title", "task", "repeat", "time"]),
    _definition(UPDATE_TOOL, "改一个已有的定时任务：换时间、换内容，或用 enabled 停下、重新打开。只填要改的字段。",
                {"schedule_id": {"type": "string", "description": "来自 schedule_list 或 schedule_create"}, **_FIELDS,
                 "enabled": {"type": "boolean", "description": "false 先停着，true 重新打开"}}, ["schedule_id"]),
]

_STATES = {"pending": "等着运行", "running": "正在运行", "done": "跑过了", "silent": "看过了，没什么要说",
           "failed": "没跑成", "missed": "错过了，当天没能运行", "stopped": "被停下了"}


def _brief(item: dict) -> dict:
    run = item["last_run"]
    return {
        "schedule_id": item["id"], "title": item["title"], "task": item["task"], "when": when_text(item),
        **{key: item[key] for key in ("repeat", "time", "date", "weekdays", "next_run_at") if item[key]},
        "state": "停着" if not item["enabled"] else ("开着" if item["next_run_at"] else "已结束"),
        **({"last_run": {"at": run["planned_at"], "result": _STATES[run["state"]],
                         **({"reason": run["error"]} if run["error"] else {})}} if run else {}),
    }


def _links(item: dict) -> set[str]:
    return web_search.links_in(str(item.get(key) or "") for key in ("title", "task"))


def _refuse_unknown_links(arguments: dict, ctx, current: dict | None = None) -> None:
    """到点时，任务里的链接算对方给的、可以直接打开，所以存的时候就要确认真是对方给的或搜到的。"""
    added = _links(arguments) - _links(current or {})
    if any(not web_search.may_open(link, ctx) for link in added):
        raise ToolError("任务里只能写对方发来的、或 web_search 搜到的链接。去掉这个链接，或请对方发一下。")


def run(name: str, arguments: dict, ctx) -> str:
    schedules, now = ScheduleStore(ctx.store), datetime.now()
    arguments = {key: value for key, value in arguments.items() if value is not None}
    try:
        if name == LIST_TOOL:
            return json.dumps({"schedules": [_brief(item) for item in schedules.listing(ctx.student_id)]}, ensure_ascii=False)
        if name == CREATE_TOOL:
            _refuse_unknown_links(arguments, ctx)
            item = schedules.create(ctx.student_id, arguments, now, source_message_id=ctx.assistant_message_id)
            return json.dumps({"created": _brief(item)}, ensure_ascii=False)
        schedule_id = str(arguments.pop("schedule_id", ""))
        _refuse_unknown_links(arguments, ctx, schedules.get(ctx.student_id, schedule_id))
        return json.dumps({"updated": _brief(schedules.update(ctx.student_id, schedule_id, arguments, now))},
                          ensure_ascii=False)
    except (ScheduleError, LookupError) as exc:
        raise ToolError(str(exc)) from None
