"""The steps of the current reply, shown live to the learner.

Unlike the learning plan (app.chat.plan), it belongs to a single reply, tracks what the AI is doing
rather than what the learner has understood, and is never carried into later turns.
"""

TOOL_NAME = "task_list"
STATUSES = ("pending", "in_progress", "completed")
MAX_STEPS = 8
MAX_TITLE = 40
MAX_INTRO = 80

DEFINITION = {
    "type": "function",
    "function": {
        "name": TOOL_NAME,
        "description": "把这次回复里你自己要做的几件事列给用户看，并随进展更新。每开始新的一步，都把它和这一步的工具一起调用一次；每次传完整清单，会覆盖上一份。"
                       "只在活儿要做一阵子、用户会想看进度时用，简单的事直接做；它不是学习计划，用户要学的内容用 update_plan。",
        "parameters": {
            "type": "object",
            "properties": {
                "intro": {"type": "string", "maxLength": MAX_INTRO,
                          "description": "第一次调用时填：用一句话告诉用户你接下来要做什么"},
                "steps": {"type": "array", "minItems": 2, "maxItems": MAX_STEPS, "items": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string", "description": "动词开头的短句，15 字左右"},
                        "status": {"type": "string", "enum": list(STATUSES)},
                    },
                    "required": ["title", "status"],
                    "additionalProperties": False,
                }},
            },
            "required": ["steps"],
            "additionalProperties": False,
        },
    },
}


def update(arguments: dict, previous: dict | None) -> dict:
    """Validate a full replacement. Only one step can be under way at a time."""
    steps = arguments.get("steps")
    if not isinstance(steps, list) or not 2 <= len(steps) <= MAX_STEPS:
        raise ValueError(f"steps 必须包含 2~{MAX_STEPS} 步。")
    cleaned, active = [], False
    for item in steps:
        title = " ".join(str(item.get("title") or "").split()) if isinstance(item, dict) else ""
        if not title:
            raise ValueError("每一步都要有 title。")
        status = item.get("status")
        if status not in STATUSES:
            raise ValueError("status 只能是 pending、in_progress 或 completed。")
        if status == "in_progress":
            status, active = ("pending" if active else status), True
        cleaned.append({"title": title[:MAX_TITLE], "status": status})
    intro = " ".join(str(arguments.get("intro") or "").split())[:MAX_INTRO]
    # 开场白只说一次，后面更新时不跟着变
    return {"intro": (previous or {}).get("intro") or intro, "steps": cleaned}


def finished(current: dict) -> dict:
    """The reply ended normally, so the step under way is done. Steps never started stay open."""
    return {**current, "steps": [
        {**step, "status": "completed"} if step["status"] == "in_progress" else step for step in current["steps"]
    ]}
