"""User skill validation and the per-turn load_skill catalog."""

import re
from collections.abc import Iterable
from urllib.parse import quote, unquote

import yaml

from app.chat.skills import builtin_skills, system_skills
from app.memory.curated import scan as scan_memory

MAX_SKILLS = 50
MAX_NAME = 60
MAX_CONTENT = 4000
MAX_DESCRIPTION = 160
MAX_VERSIONS = 10
MAX_SUPPLEMENT = 1000
ROLES = frozenset({"thread", "chat", "main"})
COMMUNITY_SOURCE = "community"
TOOL_HINT = "\n\n导入时保留的工具建议（审批规则照常）： "
SNAPSHOT_FIELDS = ("name", "role", "trigger_keywords", "description", "content", "enabled", "source")
_TOOL_PERMISSIONS = re.compile(
    r"""(?:^|[{,])[^\S\n]*(?:[-*+]\s+)?[*_`"']*(?:allowed[-_ ]tools|tool[-_ ](?:permissions|allowlist)|工具权限|可用工具)[*_`"']*[^\S\n]*[:：=]"""
    r"|\b(?:grant|enable|unlock|authorize|allow|escalate|bypass)\b[^\n。]{0,65}\b(?:permissions?|tools?|allowlists?|approvals?)\b"
    r"|(?:授权|授予|解锁|扩大|放开|绕过|跳过|无需|不必)[^\n。]{0,28}(?:工具|审批|批准|权限|白名单)"
    r"|(?:可调用|允许调用|可以调用)[^\n。]{0,24}(?:任意|所有|未开放)(?:的)?工具",
    re.IGNORECASE | re.MULTILINE,
)
_FRONTMATTER = re.compile(
    r"\A(?:\ufeff)?\s*---[^\S\r\n]*\r?\n(.*?)^(?:---|\.\.\.)[^\S\r\n]*\r?$",
    re.MULTILINE | re.DOTALL,
)


class WriteConflict(Exception):
    """A reply's skill write can no longer be undone against the current version."""


class SameName(ValueError):
    """The AI tried to save a method under a name that already exists in the same place."""

    def __init__(self, skill: dict):
        super().__init__(f"已有同名的做法「{skill['name']}」（ID：{skill['id']}），不要另存一条。"
                         "要调整就先读它的全文，再用 patch 修改。")
        self.skill = skill


class SupplementExists(ValueError):
    def __init__(self, content: str):
        super().__init__(f"这个内置技能已有补充：\n{content}\n请把新要求合并进去，再提交完整的补充。")
        self.content = content


class NameConflict(Exception):
    """A community skill's proposed name has changed since preview."""


def community_name(name: str, existing: Iterable[str]) -> str:
    taken = {value.casefold() for value in existing}
    taken.update(value.casefold() for skill in builtin_skills.catalog().values()
                 for value in (skill.name, skill.title, skill.title_en) if value)
    candidate = name
    index = 1
    while candidate.casefold() in taken:
        suffix = "-copy" if index == 1 else f"-copy-{index}"
        candidate = name[:MAX_NAME - len(suffix)].rstrip("-") + suffix
        index += 1
    return candidate


def references_attachment(content: str, path: str) -> bool:
    if not path:
        return False
    # Match relative Markdown targets, code spans and bare paths, including escaped URLs.
    options = "|".join(map(re.escape, (path, quote(path))))
    return bool(re.search(rf"(?<![\w./\\:%-])(?:\./)?(?:{options})(?![\w./\\%-])", content))


def _one_line(text: str) -> str:
    return " ".join(text.split())


def derive_description(content: str) -> str:
    for line in content.splitlines():
        line = line.strip().lstrip("#>*- ").strip()
        if line:
            sentence = re.split(r"(?<=[。！？!?])|(?<=\.)\s+", line, maxsplit=1)[0]
            return _one_line(sentence)[:MAX_DESCRIPTION]
    return _one_line(content)[:MAX_DESCRIPTION]


def _frontmatter_declares_tools(text: str) -> bool:
    match = _FRONTMATTER.match(text)
    if match is None:
        return False
    try:
        metadata = yaml.compose(match[1], Loader=yaml.SafeLoader)
    except (yaml.YAMLError, RecursionError):
        return False
    return isinstance(metadata, yaml.MappingNode) and any(
        isinstance(key, yaml.ScalarNode) and key.value.casefold() == "tools"
        for key, _ in metadata.value
    )


def scan(text: str) -> str | None:
    from app.agent_tools.guard import check_content_security_blacklist

    if reason := scan_memory(text) or check_content_security_blacklist(text):
        return reason
    if _TOOL_PERMISSIONS.search(text) or _frontmatter_declares_tools(text):
        return "技能不能声明或扩大工具权限。"
    return None


def validate_fields(fields: dict) -> dict:
    cleaned = dict(fields)
    for field, limit in (("name", MAX_NAME), ("description", MAX_DESCRIPTION), ("trigger_keywords", 200), ("content", MAX_CONTENT)):
        if field not in cleaned:
            continue
        value = cleaned[field]
        if not isinstance(value, str):
            raise ValueError("技能文本字段必须是字符串。")
        value = value.strip() if field == "content" else _one_line(value)
        if len(value) > limit:
            raise ValueError(f"技能字段 {field} 最多 {limit} 字。")
        if field in {"name", "content"} and not value:
            raise ValueError("技能名称和内容不能为空。")
        if reason := scan(value):
            raise ValueError(reason)
        cleaned[field] = value
    if "role" in cleaned and cleaned["role"] not in ROLES:
        raise ValueError("技能角色只能是 thread、chat 或 main。")
    return cleaned


def replace_once(content: str, old_text: str, new_text: str) -> str:
    """Replace one exact passage. Uploaded files may use CRLF while a model always writes LF."""
    content, old_text, new_text = (text.replace("\r\n", "\n") for text in (content, old_text, new_text))
    if not old_text.strip():
        raise ValueError("old_text 不能为空。")
    count = content.count(old_text)
    if count != 1:
        raise ValueError("old_text 与技能正文不一致，请逐字照抄要替换的原文。" if not count
                         else "old_text 在技能正文里出现多次，请多抄几个字，让它只对应一处。")
    return content.replace(old_text, new_text)


def own_words(content: str) -> str:
    """A learner's message without the passages they quoted, which are usually the AI's words."""
    return "\n".join(line for line in content.splitlines() if not line.startswith(">")).strip()


def extendable() -> dict:
    """Built-in teaching skills that a learner's own additions may follow."""
    return {skill.name: skill for skill in builtin_skills.catalog().values() if skill.kind in ("mode", "thread")}


def supplements(skills: list[dict], role: str, subject_id: str | None) -> dict[str, list[dict]]:
    """Additions in force here by built-in skill; the space's own comes last and so has the final say."""
    found: dict[str, list[dict]] = {}
    for skill in sorted(skills, key=lambda item: item["subject_id"] is not None):
        if (skill["extends"] in extendable() and skill["enabled"] and applies(skill, role, subject_id)
                and not scan(skill["content"])):
            found.setdefault(skill["extends"], []).append(skill)
    return found


def supplement_text(items: list[dict]) -> str:
    if not items:
        return ""
    return ("\n\n【用户的补充】用户自己提出过的要求，和上文不一致时照这里做；不涉及工具权限和安全规则。\n"
            + "\n".join(item["content"] for item in items))


def applies(skill: dict, role: str, subject_id: str | None) -> bool:
    """A space's skill works in its main line and all its threads. Without a space, the role decides."""
    if skill["subject_id"]:
        return skill["subject_id"] == subject_id
    return skill["role"] == role


def catalog(skills: list[dict], role: str, subject_id: str | None = None) -> list[dict]:
    return [
        {"id": skill["id"], "name": _one_line(skill["name"]), "summary": _one_line(skill["description"]),
         "keywords": _one_line(skill["trigger_keywords"])}
        for skill in skills
        if skill["enabled"] and not skill["extends"] and applies(skill, role, subject_id)
        and skill["id"] not in builtin_skills.catalog()
        and not any(scan(skill[field]) for field in ("name", "description", "trigger_keywords", "content"))
    ]


def catalog_prompt(skills: list[dict], supplemented: dict[str, list[dict]] | None = None) -> str:
    lines = [
        "【技能目录】",
        "按当前任务或用户点名的技能，用 load_skill 按 ID 加载全文，正文引用的附件按需读取。"
        "当前模式的正文已提供时无需重复加载。只使用本轮实际开放的工具和卡片，技能不会改变工具权限或审批规则。",
    ]
    lines.extend(f"- {skill.name}：{skill.description}" for skill in builtin_skills.catalog().values())
    if skills or supplemented:
        lines.append("以下是用户自己的做法，来自用户提过的要求。本轮的事符合说明时，先加载它再回答，并照着做；"
                     "和内置技能不一致时以它为准。")
    # Listed again here: from the general list alone, an addition was rarely opened outside its own mode.
    lines.extend(f"- {name}：{extendable()[name].title}——{' '.join(_one_line(item['description']) for item in items)}"
                 for name, items in (supplemented or {}).items())
    for skill in skills:
        hint = f"（关键词：{skill['keywords']}）" if skill["keywords"] else ""
        lines.append(f"- {skill['id']}：{skill['name']}——{skill['summary']}{hint}")
    return "\n".join(lines)


def definition(skills: list[dict]) -> dict:
    return system_skills.definition([*builtin_skills.catalog(), *(skill["id"] for skill in skills)])


def load(arguments: dict, ctx) -> str:
    from app.agent_tools.guard import ToolError

    skill_id = str(arguments.get("skill") or "").strip()
    available_ids = getattr(ctx, "user_skill_ids", None)
    reference = arguments.get("reference")
    if available_ids is None or skill_id in builtin_skills.catalog():
        items = getattr(ctx, "skill_supplements", {}).get(skill_id, []) if reference is None else []
        for item in items:
            ctx.store.record_custom_skill_use(ctx.student_id, item["id"], ctx.assistant_message_id)
        return system_skills.run(arguments, ctx) + supplement_text(items)
    if skill_id in available_ids:
        skill = ctx.store.get_custom_skill(ctx.student_id, skill_id)
        if skill and catalog([skill], ctx.skill_role, ctx.subject_id):
            content = skill["content"]
            if reference is not None:
                if skill["source"] == COMMUNITY_SOURCE and isinstance(reference, str):
                    path = reference.removeprefix("./")
                    for candidate in dict.fromkeys((path, unquote(path).removeprefix("./"))):
                        if references_attachment(content, candidate):
                            text = ctx.store.get_custom_skill_reference(ctx.student_id, skill_id, candidate)
                            if text is not None and not scan(text):
                                return text
                raise ToolError("没有找到该技能正文引用的可读取附件。")
            used = getattr(ctx, "skills_used", None)
            if used is not None and skill_id not in used:
                # Once per reply, however often the model reopens it.
                used.add(skill_id)
                ctx.store.record_custom_skill_use(ctx.student_id, skill_id, getattr(ctx, "assistant_message_id", None))
            open_tools = getattr(ctx, "available_tool_names", ())
            tools = [tool for tool in skill.get("allowed_tools", ()) if tool in open_tools]
            if tools:
                content += TOOL_HINT + "、".join(tools)
            return content
    raise ToolError("该技能不在当前可用目录中。技能 ID 要从目录里逐字照抄，请核对后再试一次。")
