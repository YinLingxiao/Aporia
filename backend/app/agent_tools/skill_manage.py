"""Agent-facing writes to the current learner's own methods, saved at once and undoable under the reply."""

import asyncio
import json

from app.agent_tools.guard import ToolError
from app.chat.skills import builtin_skills, system_skills, user_skills

TOOL_NAME = "skill_manage"
RECENT_USER_MESSAGES = 4
MIN_QUOTE = 4  # a shorter message has to be quoted whole
_FIELDS = {
    "create": {"action", "name", "description", "content", "quote"},
    "patch": {"action", "skill_id", "description", "old_text", "new_text", "quote"},
    "extend": {"action", "skill_id", "content", "quote"},
    "disable": {"action", "skill_id", "quote"},
}
_TEXT_FIELDS = {"content", "description", "old_text", "new_text", "quote"}
_BLOCKED_ARGUMENTS = '{"_blocked":true}'
_INVALID_ARGUMENTS = '{"_invalid":true}'


def definition() -> dict:
    return {
        "type": "function",
        "function": {
            "name": TOOL_NAME,
            "description": (
                "当场存下、修改或停用用户的做法（以后遇到同类问题照着做的步骤）。"
                "只在用户亲口提出长期要求时用：以后这类题都按某套步骤来、把刚才的方法记下来、某个做法要改或别再用。"
                "规定先后步骤的要求都算做法，比如讲错题先让我重做、讲新概念先问我怎么想、讲完出一道题；"
                "只针对这一次的要求不用；讲短一点、多举例子这类说话偏好用 memory（有的话）。"
                "create 存一套新步骤；extend 给目录里的内置技能加上用户的补充（讲解、练习、整理讲义等）；"
                "patch 把用户技能正文里的 old_text 换成 new_text，要先用 load_skill 读到全文，下一步再改；"
                "disable 停用一条用户技能或内置技能的补充。"
                "已有对应的内置技能时用 extend，已有同类的用户技能时用 patch，都没有才 create。"
                "存好后界面会在回复下显示并提供撤销，正文用平常话说一句以后会怎么做就行，不用提“技能”。"
                "正文是具体步骤，不能声明工具权限。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": list(_FIELDS)},
                    "quote": {"type": "string", "description": "用户提出这个要求的原话，从最近几条消息里逐字摘一段"},
                    "skill_id": {"type": "string", "description": "patch、extend、disable 使用：目录里的技能 ID"},
                    "name": {"type": "string", "description": "create 使用：不超过 12 个字，用户一看就懂"},
                    "description": {"type": "string", "description": "一句话说明什么时候用"},
                    "content": {"type": "string", "description": (
                        "create 使用：第一句写什么时候用，接着是编号的步骤，对同类题都成立。"
                        "extend 使用：完整的补充，一两句话，只写用户要求的")},
                    "old_text": {"type": "string", "description": "patch 使用：正文里要替换的原文，逐字照抄且只对应一处"},
                    "new_text": {"type": "string", "description": "patch 使用：替换后的文字；留空表示删掉 old_text"},
                },
                "required": ["action", "quote"],
                "additionalProperties": False,
            },
        },
    }


def _valid_shape(arguments: dict) -> bool:
    if any(not isinstance(value, str) for value in arguments.values()):
        return False
    action = arguments.get("action")
    if action not in _FIELDS or arguments.keys() - _FIELDS[action] or not arguments.get("quote"):
        return False
    if action == "create":
        return bool(arguments.get("name") and arguments.get("content"))
    if not arguments.get("skill_id"):
        return False
    if action == "disable":
        return True
    if action == "extend":
        return bool(arguments.get("content"))
    replaces = {"old_text", "new_text"} & arguments.keys()
    return bool(arguments.get("old_text")) and len(replaces) == 2 if replaces else "description" in arguments


def _safe_arguments(raw: str, parse) -> str:
    try:
        arguments = parse(raw)
    except (ValueError, ToolError):
        return _INVALID_ARGUMENTS
    if not _valid_shape(arguments):
        return _INVALID_ARGUMENTS
    # The quote is the learner's own message, which the conversation already contains.
    if any(user_skills.scan(value) for key, value in arguments.items() if key != "quote"):
        return _BLOCKED_ARGUMENTS
    return json.dumps(arguments, ensure_ascii=False)


def sanitize_call(call: dict, parse) -> None:
    """Replace rejected arguments before they reach the reply, stream or checkpoint."""
    arguments = _safe_arguments(call.get("arguments") or "{}", parse)
    call["arguments"] = arguments
    part = call.get("gemini_part")
    if isinstance(part, dict) and isinstance(part.get("functionCall"), dict):
        # Gemini replays this native part separately from the normalized arguments.
        part["functionCall"]["args"] = json.loads(arguments)


def history_call(call: dict, arguments: dict) -> dict:
    if not _TEXT_FIELDS & arguments.keys():
        return call
    brief = {key: value for key, value in arguments.items() if key not in _TEXT_FIELDS}
    replay = {**call, "function": {**call["function"], "arguments": json.dumps(brief, ensure_ascii=False)}}
    part = call.get("gemini_part")
    if isinstance(part, dict) and isinstance(part.get("functionCall"), dict):
        replay["gemini_part"] = {**part, "functionCall": {**part["functionCall"], "args": brief}}
    return replay


def loaded_text(records: list[dict], skill_id: str) -> str | None:
    """Full text of the skill as last loaded in this reply, or None."""
    for item in reversed(records):
        if item.get("name") != system_skills.TOOL_NAME or item.get("ok") is not True:
            continue
        try:
            arguments = json.loads(item.get("arguments") or "{}")
        except ValueError:
            continue
        if (isinstance(arguments, dict) and str(arguments.get("skill") or "").strip() == skill_id
                and arguments.get("reference") is None):
            return item["output"].split(user_skills.TOOL_HINT, 1)[0]
    return None


def _said(quote: str, messages: list[str]) -> str:
    quote = quote.strip()
    if not quote or not any(quote in text if len(quote) >= MIN_QUOTE else quote == text.strip(" 。！？!?.\n")
                            for text in messages):
        raise ToolError("quote 必须逐字摘自用户最近的消息；用户没有提出过长期要求时，不要保存或改动做法。")
    return quote


async def run(arguments: dict, ctx) -> str:
    if arguments == {"_blocked": True}:
        raise ToolError("技能内容未通过安全检查。")
    if not _valid_shape(arguments):
        raise ToolError("技能管理参数无效。")
    if not getattr(ctx, "skill_role", None) or not getattr(ctx, "assistant_message_id", None):
        raise ToolError("当前回合不能管理技能。")

    action, skill_id = arguments["action"], arguments.get("skill_id")
    evidence = {"quote": _said(arguments["quote"], ctx.skill_user_words), "message_id": ctx.assistant_message_id}
    place = {"role": ctx.skill_role, "subject_id": ctx.subject_id}
    builtin = skill_id in builtin_skills.catalog()
    changed = True
    if action == "create":
        updated = await asyncio.to_thread(
            ctx.store.create_custom_skill, ctx.student_id, name=arguments["name"], content=arguments["content"],
            description=arguments.get("description", ""), source="ai", **place, **evidence,
        )
    elif action == "extend":
        if not builtin:
            raise ToolError("extend 只用于目录里的内置技能；用户技能请用 patch。")
        try:
            updated = await asyncio.to_thread(
                ctx.store.extend_builtin_skill, ctx.student_id, skill_id, arguments["content"], **place, **evidence,
                seen_content=[ctx.skill_edits.get(skill_id)],
            )
        except user_skills.SupplementExists as exc:
            # The refusal shows the current text, so the next attempt is based on it.
            ctx.skill_edits[skill_id] = exc.content
            raise
        ctx.skill_edits[skill_id] = updated["content"]
    else:
        if builtin:
            if action == "patch":
                raise ToolError("内置技能的正文不能改，请用 extend 加上用户的补充。")
            skill_id = next((item["id"] for item in ctx.skill_supplements.get(skill_id, [])), None)
            if skill_id is None:
                raise ToolError("这个内置技能没有用户的补充，不能停用。")
        skill = await asyncio.to_thread(ctx.store.get_custom_skill, ctx.student_id, skill_id)
        if skill is None or not user_skills.applies(skill, ctx.skill_role, ctx.subject_id):
            raise ToolError("没有找到该用户技能。")
        fields = {}
        if action == "disable":
            fields["enabled"] = False
        else:
            seen = [text for text in (loaded_text(ctx.skill_records, skill_id), ctx.skill_edits.get(skill_id)) if text is not None]
            if not seen:
                raise ToolError("修改前要先看到技能全文：请先单独用 load_skill 加载它，下一步再修改。")
            fields = {**{key: arguments[key] for key in ("description", "old_text", "new_text") if key in arguments},
                      "seen_content": seen}
        updated, changed = await asyncio.to_thread(
            ctx.store.update_custom_skill_with_status, ctx.student_id, skill_id, **fields, **evidence,
        )
        if updated is None:
            raise ToolError("没有找到该用户技能。")
        if action == "patch":
            # The model knows the text it just produced, so it can go on to the next passage.
            ctx.skill_edits[skill_id] = updated["content"]
    if not changed:
        return json.dumps({"id": updated["id"], "enabled": updated["enabled"], "changed": False,
                           "message": "内容未变化"}, ensure_ascii=False)
    return json.dumps({"id": updated["id"], "enabled": updated["enabled"],
                       "scope": "本学习空间" if updated["subject_id"] else "通用"}, ensure_ascii=False)
