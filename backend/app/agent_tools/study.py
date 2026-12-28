"""Personal assistant study-overview tools and transactional suggestion scheduling."""

import json
from datetime import date

from fastapi import HTTPException

from app.agenda import store as agenda
from app.agent_tools.guard import ToolError
from app.learner import overview

OVERVIEW_TOOL = "learning_overview"
SUGGEST_TOOL = "suggest_study"
NAMES = {OVERVIEW_TOOL, SUGGEST_TOOL}

MAX_RESULT = 8000
MAX_SUGGESTIONS = 3
MAX_ADVICE_LEN = 80
ASSISTANT_TASK_SOURCE = "assistant"

DEFINITIONS = [
    {
        "type": "function",
        "function": {
            "name": OVERVIEW_TOOL,
            "description": (
                "读取学情（只读，数字与依据由程序计算）。不传参数：全部学习空间的概览与候选复习项，回答“该先学什么”前先这样调用。"
                "传 space_id：看某一个空间的详情，包括它的 Memory.md、每个知识点的掌握情况和支线列表。"
            ),
            "parameters": {
                "type": "object",
                "properties": {"space_id": {"type": "string", "description": "概览里 spaces 的 id"}},
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": SUGGEST_TOOL,
            "description": (
                "把从 learning_overview 选出的 1–3 条学习建议以卡片形式附在本条回复上。"
                "只传 candidate_id 和不超过 80 字的建议 advice；标题、理由、依据和用时均由服务端重查填写。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_SUGGESTIONS,
                        "items": {
                            "type": "object",
                            "properties": {
                                "candidate_id": {"type": "string", "description": "learning_overview 返回的候选 id（kp:… 或 mem:…）"},
                                "advice": {"type": "string", "minLength": 1, "maxLength": MAX_ADVICE_LEN,
                                           "description": "给学习者的一句建议，不超过 80 字"},
                            },
                            "required": ["candidate_id", "advice"],
                            "additionalProperties": False,
                        },
                    },
                },
                "required": ["items"],
                "additionalProperties": False,
            },
        },
    },
]


def _serialize_within(data: dict, limit: int) -> str:
    """Drop trailing candidates (then spaces) so truncated output always stays valid JSON."""
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    if len(text) <= limit:
        return text
    candidates = list(data.get("candidates") or [])
    trimmed = {**data, "candidates": candidates}
    while candidates and len(text) > limit:
        candidates.pop()
        text = json.dumps(trimmed, ensure_ascii=False, separators=(",", ":"))
    if len(text) <= limit:
        return text
    spaces = list(data.get("spaces") or [])
    trimmed["spaces"] = spaces
    while spaces and len(text) > limit:
        spaces.pop()
        text = json.dumps(trimmed, ensure_ascii=False, separators=(",", ":"))
    return text


def _serialize_detail(data: dict, limit: int) -> str:
    """Same idea for one space: drop the least useful tail of each list and say how much was left out."""
    trimmed = {**data, **{key: list(data[key]) for key in ("points", "threads", "memory_md")}}
    text = json.dumps(trimmed, ensure_ascii=False, separators=(",", ":"))
    for key, keep in (("points", 40), ("threads", 10), ("points", 0), ("threads", 0), ("memory_md", 0)):
        while len(text) > limit and len(trimmed[key]) > keep:
            trimmed[key].pop()
            trimmed.setdefault("omitted", {})[key] = len(data[key]) - len(trimmed[key])
            text = json.dumps(trimmed, ensure_ascii=False, separators=(",", ":"))
    return text


def _open_task_id(db, student_id: str, suggestion_id: str) -> str | None:
    """The open agenda task already covering this candidate, so suggesting it again never duplicates it."""
    prefix, _, target = suggestion_id.partition(":")
    if prefix == "kp":
        # A task may point at the knowledge point itself or at one of its linked misconceptions.
        match = "(knowledge_id = ? OR memory_id IN (SELECT memory_id FROM knowledge_memory_links WHERE knowledge_id = ?))"
        params = (student_id, target, target)
    else:
        match, params = "memory_id = ?", (student_id, target)
    row = db.execute(
        f"SELECT id FROM agenda_tasks WHERE student_id = ? AND status = 'open' AND {match} "
        "ORDER BY created_at, id LIMIT 1", params,
    ).fetchone()
    return row["id"] if row else None


def _build_suggestion(candidate: dict, advice: str, task_id: str | None) -> dict:
    # Copy facts exclusively from find_candidates; ignore anything else the model sent.
    evidence = [
        {"kind": str(ev["kind"]), "text": str(ev["text"]), "created_at": str(ev["created_at"])}
        for ev in (candidate.get("evidence") or [])
        if isinstance(ev, dict)
    ]
    return {
        "id": str(candidate["id"]),
        "subject_id": candidate.get("subject_id"),
        "subject_name": candidate.get("subject_name"),
        "topic": str(candidate["topic"]),
        "reasons": list(candidate.get("reasons") or []),
        "evidence": evidence,
        "minutes": int(candidate["minutes"]),
        "advice": advice,
        "task_id": task_id,
    }


def _parse_suggest_items(arguments: dict) -> list[tuple[str, str]]:
    raw_items = arguments.get("items")
    if not isinstance(raw_items, list) or not (1 <= len(raw_items) <= MAX_SUGGESTIONS):
        raise ToolError(f"items 必须是 1 到 {MAX_SUGGESTIONS} 条的数组。")
    parsed: list[tuple[str, str]] = []
    seen: set[str] = set()
    for item in raw_items:
        if not isinstance(item, dict):
            raise ToolError("items 中的每一项必须是对象。")
        raw_id = item.get("candidate_id")
        raw_advice = item.get("advice")
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise ToolError("每条建议必须包含有效的 candidate_id。")
        if not isinstance(raw_advice, str):
            raise ToolError("每条建议必须包含 advice 字符串。")
        candidate_id = raw_id.strip()
        advice = raw_advice.strip()
        if not advice or len(advice) > MAX_ADVICE_LEN:
            raise ToolError(f"advice 必须是 1 到 {MAX_ADVICE_LEN} 字。")
        if candidate_id in seen:
            raise ToolError(f"candidate_id 重复：{candidate_id}")
        seen.add(candidate_id)
        parsed.append((candidate_id, advice))
    return parsed


def run(name: str, arguments: dict, ctx) -> str:
    if name == OVERVIEW_TOOL:
        if not getattr(ctx, "allow_learning_overview", False):
            raise ToolError("只有助理对话可以调用 learning_overview。")
        if set(arguments) - {"space_id"}:
            raise ToolError("learning_overview 只接受 space_id。")
        space_id = str(arguments.get("space_id") or "").strip()
        if space_id:
            detail = overview.space_detail(ctx.store, ctx.student_id, space_id)
            if detail is None:
                raise ToolError("没有这个学习空间。先不带参数调用一次，从 spaces 里取 id。")
            return _serialize_detail(detail, MAX_RESULT)
        data = overview.learning_overview(ctx.store, ctx.student_id)
        return _serialize_within(data, MAX_RESULT)

    if name == SUGGEST_TOOL:
        if not getattr(ctx, "allow_suggest_study", False):
            raise ToolError("只有助理对话可以调用 suggest_study。")
        assistant_message_id = getattr(ctx, "assistant_message_id", None)
        if not assistant_message_id:
            raise ToolError("缺少当前回复上下文，无法保存建议。")
        items = _parse_suggest_items(arguments)
        ids = [candidate_id for candidate_id, _ in items]
        found = overview.find_candidates(ctx.store, ctx.student_id, ids)
        missing = [candidate_id for candidate_id in ids if candidate_id not in found or not isinstance(found[candidate_id], dict)]
        if missing:
            raise ToolError(f"以下候选 id 无效或已失效：{', '.join(missing)}")
        agenda.ensure(ctx.store)
        with ctx.store.connection() as db:
            suggestions = [
                _build_suggestion(found[candidate_id], advice, _open_task_id(db, ctx.student_id, candidate_id))
                for candidate_id, advice in items
            ]
        with ctx.store.connection() as db:
            # This runs in a worker thread that "stop" cannot interrupt: never write to a finished reply.
            saved = db.execute(
                "UPDATE conversation_messages SET meta_json = json_set(meta_json, '$.study_suggestions', json(?)) "
                "WHERE id = ? AND status = 'streaming'",
                (json.dumps(suggestions, ensure_ascii=False), assistant_message_id),
            ).rowcount
        if not saved:
            raise ToolError("本条回复已经结束，建议没有保存。")
        return json.dumps({"saved": len(suggestions), "study_suggestions": suggestions}, ensure_ascii=False)

    raise ToolError(f"未知学习助理工具：{name}")


def _save_task_id(db, message_id: str, suggestions: list[dict], target: dict, task_id: str) -> list[dict]:
    target["task_id"] = task_id
    db.execute(
        "UPDATE conversation_messages SET meta_json = json_set(meta_json, '$.study_suggestions', json(?)) WHERE id = ?",
        (json.dumps(suggestions, ensure_ascii=False), message_id),
    )
    return suggestions


def schedule_study_suggestion(
    store, student_id: str, conversation_id: str, message_id: str, suggestion_id: str, scheduled_date: str,
) -> list[dict]:
    agenda.ensure(store)
    with store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""
            SELECT m.status, m.meta_json
            FROM conversation_messages m
            JOIN conversations c ON c.id = m.conversation_id
            WHERE m.id = ? AND m.conversation_id = ? AND c.student_id = ? AND c.kind = 'assistant'
              AND m.role = 'assistant'
            """, (message_id, conversation_id, student_id)).fetchone()
        if row is None:
            raise HTTPException(404, "复习建议不存在。")
        meta = json.loads(row["meta_json"])
        suggestions = meta.get("study_suggestions")
        if not isinstance(suggestions, list):
            raise HTTPException(404, "复习建议不存在。")
        target = next((item for item in suggestions if isinstance(item, dict) and item.get("id") == suggestion_id), None)
        if target is None:
            raise HTTPException(404, "复习建议不存在。")
        if row["status"] != "complete":
            raise HTTPException(409, "回复尚未完成，暂时不能加入日程。")
        if scheduled_date < date.today().isoformat():
            raise HTTPException(422, "计划日期不能早于今天。")
        if target.get("task_id") and db.execute(
            "SELECT 1 FROM agenda_tasks WHERE id = ? AND student_id = ? AND status != 'cancelled'",
            (target["task_id"], student_id),
        ).fetchone():
            return suggestions

        existing = _open_task_id(db, student_id, suggestion_id)
        if existing is not None:
            return _save_task_id(db, message_id, suggestions, target, existing)

        subject_id = target.get("subject_id")
        if subject_id is not None and db.execute(
            "SELECT 1 FROM subjects WHERE id = ? AND student_id = ?", (subject_id, student_id),
        ).fetchone() is None:
            subject_id = None

        knowledge_id = None
        memory_id = None
        if suggestion_id.startswith("kp:"):
            candidate_kp = suggestion_id[3:]
            # knowledge_points has an FK on agenda_tasks.knowledge_id; drop deleted ones.
            if db.execute(
                "SELECT 1 FROM knowledge_points WHERE id = ? AND student_id = ?", (candidate_kp, student_id),
            ).fetchone():
                knowledge_id = candidate_kp
        elif suggestion_id.startswith("mem:"):
            memory_id = suggestion_id[4:]

        task_data = {
            "title": f"复习：{target['topic']}"[:200],
            "notes": target.get("advice") or "",
            "subject_id": subject_id,
            "scheduled_date": scheduled_date,
            "duration_minutes": target.get("minutes"),
            "source": ASSISTANT_TASK_SOURCE,
            "memory_id": memory_id,
        }
        if knowledge_id is not None:
            task_data["knowledge_id"] = knowledge_id
        created = agenda.insert(db, student_id, task_data)
        return _save_task_id(db, message_id, suggestions, target, created["id"])
