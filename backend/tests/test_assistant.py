"""Contract tests for the global personal assistant (CONTRACT.md section 2)."""

import asyncio
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.agenda import store as agenda_store
from app.agent_tools import run as run_tool, study as study_tools
from app.agent_tools.guard import ToolError
from app.chat.agent import chat_messages, learning_context
from app.chat.prompts import CONTEXT_PROMPTS, ROLE_PROMPTS
from app.agent_tools import web_search
from app.chat.service import ASSISTANT_TOOLS, ASSISTANT_WEB_FETCH, ChatService
from app.chat.store import ChatStore
from app.learner import overview
from app.main import create_app
from app.memory.store import Store
from app.models.schemas import DEMO_STUDENT
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, parse
from tests.test_file_attachments import slides_bytes

STUDENT = DEMO_STUDENT
OTHER_STUDENT = "other-student"
EXPECTED_ASSISTANT_TOOLS = {
    "create_page",
    "edit_page",
    "read_page",
    "learning_overview",
    "suggest_study",
    "agenda_list",
    "agenda_add",
    "agenda_update",
    "session_search",
    "memory",
    "web_search",
    "web_fetch",
    "schedule_list",
    "schedule_create",
    "schedule_update",
}


class ToolCaptureChat(FakeChat):
    """Fake model supporting tool calls and recording exact tools passed per call."""

    def __init__(self, steps=(), analyses=()):
        super().__init__(analyses=analyses)
        self.steps = list(steps)
        self.tool_calls_seen = []

    async def stream(self, messages, tools=None):
        names = {tool["function"]["name"] for tool in tools or []}
        self.calls.append(list(messages))
        self.tool_calls_seen.append(names)
        step = self.steps.pop(0) if self.steps else {"text": "好的。"}
        if isinstance(step, Exception):
            raise step
        if step.get("text"):
            yield "text", step["text"]
        if step.get("tool_calls"):
            yield "tool_calls", step["tool_calls"]
        yield "finish", step.get("finish", "stop")


class DummyMaterialLibrary:
    def __init__(self):
        self.searched = False

    def search(self, *args, **kwargs):
        self.searched = True
        return []

    def search_scoped(self, *args, **kwargs):
        self.searched = True
        return []


def _make_app(tmp_path, model, *, library=None):
    settings = isolated_settings(tmp_path)
    app = create_app(settings, chat_model=model)
    client = TestClient(app)
    client.__enter__()
    service = app.state.chat_service
    if library is not None:
        service.library = library
    return app, client, app.state.store, service.store, service


def _close_client(client):
    client.__exit__(None, None, None)


def _candidate(cid, *, subject_id="subj-1", subject_name="数据结构", topic="循环队列判满", minutes=20,
               reasons=None, evidence=None):
    return {
        "id": cid,
        "subject_id": subject_id,
        "subject_name": subject_name,
        "topic": topic,
        "knowledge_id": cid[3:] if cid.startswith("kp:") else None,
        "memory_id": cid[4:] if cid.startswith("mem:") else None,
        "reasons": list(reasons if reasons is not None else ["quiz_wrong"]),
        "mastery_level": "unmastered" if cid.startswith("kp:") else None,
        "evidence": list(evidence if evidence is not None else [
            {"kind": "quiz", "text": f"微测答错：{topic}", "created_at": "2026-12-21T10:00:00+00:00"},
        ]),
        "minutes": minutes,
        "scheduled": False,
    }


def _send_assistant(client, conv_id, content="这周我该先学什么？", req_id="req-asst-0001", mode=None):
    body = {"content": content, "client_request_id": req_id}
    if mode is not None:
        body["mode"] = mode
    response = client.post(f"/api/conversations/{conv_id}/messages", json=body)
    assert response.status_code == 200, response.text
    return parse(response.text)


def _create_space_with_kp(chat_store, student_id=STUDENT, space_name="数据结构", kp_name="循环队列判满"):
    subject = chat_store.create_subject(student_id, space_name, "", "")
    with chat_store.connection() as db:
        kp_id = "kp-test-1"
        db.execute(
            "INSERT INTO knowledge_points(id, student_id, subject_id, name, name_key, source, sort_order) "
            "VALUES (?, ?, ?, ?, ?, 'outline', 0)",
            (kp_id, student_id, subject.id, kp_name, kp_name),
        )
    return subject, kp_id


def test_get_assistant_singleton_and_concurrency(tmp_path):
    model = ToolCaptureChat()
    _, client, store, chat_store, _ = _make_app(tmp_path, model)

    first = client.get("/api/assistant")
    assert first.status_code == 200
    data = first.json()
    assert data["kind"] == "assistant"
    assert data["title"] == "助理"
    assert data["title_source"] == "user"
    assert data["subject_id"] is None

    second = client.get("/api/assistant")
    assert second.status_code == 200
    assert second.json()["id"] == data["id"]

    # Concurrent store calls must still yield exactly one row.
    with ThreadPoolExecutor(max_workers=8) as pool:
        ids = list(pool.map(lambda _: chat_store.get_or_create_assistant(OTHER_STUDENT), range(8)))
    assert len(set(ids)) == 1
    assert ids[0] != data["id"]

    # Partial unique index directly rejects a second assistant row for the same student.
    with pytest.raises(sqlite3.IntegrityError):
        with store.connection() as db:
            db.execute(
                "INSERT INTO conversations(id, student_id, title, title_source, kind, created_at, updated_at) "
                "VALUES ('dup-asst', ?, '助理', 'user', 'assistant', '2026-12-22T00:00:00+00:00', '2026-12-22T00:00:00+00:00')",
                (STUDENT,),
            )

    # Not listed in GET /api/conversations or recent_conversations even after sending a message.
    events = _send_assistant(client, data["id"], "你好", "req-asst-list01")
    assert any(event == "done" for event, _ in events)
    assert client.get("/api/conversations").json() == []
    other_chat_id = chat_store.create_conversation(STUDENT, title="普通对话", problem=None, client_request_id="req-chat-0001")
    recent = chat_store.recent_conversations(STUDENT, other_chat_id)
    assert all(item["conversation_id"] != data["id"] for item in recent)
    # Assistant title stays fixed as "助理".
    assert client.get(f"/api/conversations/{data['id']}").json()["title"] == "助理"


def test_assistant_delete_and_move_return_409_and_old_db_upgrade(tmp_path):
    # Simulate an old database without `conversations.kind`.
    settings = isolated_settings(tmp_path)
    store = Store(settings.resolved_database_path())
    store.initialize()
    with store.connection() as db:
        db.execute("CREATE TABLE conversations ("
                   "id TEXT PRIMARY KEY, student_id TEXT NOT NULL, title TEXT NOT NULL, "
                   "title_source TEXT NOT NULL, client_request_id TEXT, legacy_session_id TEXT UNIQUE, "
                   "created_at TEXT NOT NULL, updated_at TEXT NOT NULL)")
        db.execute("INSERT INTO conversations VALUES "
                   "('old-1', ?, '旧对话', 'user', NULL, NULL, '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')",
                   (STUDENT,))
    chat_store = ChatStore(store)
    chat_store.initialize()
    # Repeated initialize must be idempotent.
    chat_store.initialize()
    assert any(c.id == "old-1" and c.kind == "chat" for c in chat_store.list_conversations(STUDENT))

    model = ToolCaptureChat()
    with TestClient(create_app(settings, chat_model=model)) as client:
        asst = client.get("/api/assistant").json()
        subject = chat_store.create_subject(STUDENT, "高数", "", "")

        # Delete and move return 409.
        assert client.delete(f"/api/conversations/{asst['id']}").status_code == 409
        assert client.patch(f"/api/conversations/{asst['id']}", json={"subject_id": subject.id}).status_code == 409
        assert client.get(f"/api/conversations/{asst['id']}").status_code == 200
        assert client.get(f"/api/conversations/{asst['id']}").json()["subject_id"] is None

        # Model switch and stop work normally.
        assert client.put(f"/api/conversations/{asst['id']}/model", json={"model_key": None}).status_code == 200
        assert client.post(f"/api/conversations/{asst['id']}/stop").status_code == 200


@pytest.mark.parametrize("mode", [None, "explain", "solve", "practice", "plan", "research", "organize", "review"])
def test_assistant_tool_whitelist_ignores_mode_and_strips_tutoring_context(tmp_path, mode):
    library = DummyMaterialLibrary()
    model = ToolCaptureChat(steps=[{"text": "先看看你的整体学情。"}])
    _, client, _, chat_store, _ = _make_app(tmp_path, model, library=library)
    chat_store.create_custom_skill(
        STUDENT, name="教学技能", role="chat", trigger_keywords="学什么", content="用苏格拉底法提问。",
    )
    asst_id = client.get("/api/assistant").json()["id"]

    events = _send_assistant(client, asst_id, "这周我该先学什么？", f"req-mode-{mode or 'none'}", mode=mode)
    assert events[-1][0] == "analysis" and events[-1][1] == {"skipped": True}
    assert model.tool_calls_seen == [EXPECTED_ASSISTANT_TOOLS]
    assert ASSISTANT_TOOLS == EXPECTED_ASSISTANT_TOOLS
    assert not library.searched
    # No turn analysis model call was made.
    assert model.analysis_calls == []

    # Check assembled system prompt and context.
    sent_messages = model.calls[0]
    system_prompt = sent_messages[0]["content"]
    assert "私人助理" in system_prompt
    # Its own persona: no line is shared with the chat or learning-space prompts.
    lines = {line for line in (ROLE_PROMPTS["assistant"] + "\n" + CONTEXT_PROMPTS["assistant"]).splitlines() if line.strip()}
    for role in ("chat", "main", "thread"):
        assert not lines & set((ROLE_PROMPTS[role] + "\n" + CONTEXT_PROMPTS[role]).splitlines())
    # The real model moved tasks and claimed lessons were created until these two lines were added.
    assert "对方没开口时，日程一处都不改" in system_prompt
    assert "你不能替对方把讲解或题目放进去" in system_prompt
    # Every tool the assistant gets is explained.
    assert all(name in system_prompt for name in ASSISTANT_TOOLS)
    assert "教学技能" not in system_prompt
    assert "knowgap-widget" not in system_prompt
    ctx = learning_context(sent_messages)
    assert "available_exercises" not in ctx
    assert "prior_knowledge_anchors" not in ctx
    assert ctx["recommended_widget"] is None
    assert ctx["course_sources"] == []


def test_other_roles_never_receive_study_tools(tmp_path):
    model = ToolCaptureChat(steps=[{"text": "ok"}, {"text": "ok"}, {"text": "ok"}, {"text": "ok"}])
    _, client, _, chat_store, _ = _make_app(tmp_path, model)
    subject = chat_store.create_subject(STUDENT, "数据结构", "", "")
    chat_id = chat_store.create_conversation(STUDENT, title="闲聊", problem=None, client_request_id="req-role-chat")
    thread_id = chat_store.create_thread(STUDENT, subject.id, title="支线", anchor_message_id=None,
                                         client_request_id="req-role-thread")

    for conv_id, req_id, mode in [
        (chat_id, "req-r-chat-1", None),
        (chat_id, "req-r-chat-2", "plan"),
        (subject.main_conversation_id, "req-r-main-1", None),
        (thread_id, "req-r-thread-1", None),
    ]:
        _send_assistant(client, conv_id, "你好", req_id, mode=mode)

    assert len(model.tool_calls_seen) == 4
    for tool_set in model.tool_calls_seen:
        assert "learning_overview" not in tool_set
        assert "suggest_study" not in tool_set

    # Direct tool invocation guard refuses non-assistant contexts.
    non_asst_ctx = SimpleNamespace(
        store=chat_store, student_id=STUDENT, conversation_id=chat_id,
        assistant_message_id="fake", allow_learning_overview=False, allow_suggest_study=False,
    )
    with pytest.raises(ToolError):
        asyncio.run(run_tool("learning_overview", {}, non_asst_ctx))
    with pytest.raises(ToolError):
        asyncio.run(run_tool("suggest_study", {"items": [{"candidate_id": "kp:1", "advice": "hi"}]}, non_asst_ctx))


def test_learning_overview_truncates_to_valid_json_and_rejects_args(tmp_path, monkeypatch):
    _, client, _, chat_store, _ = _make_app(tmp_path, ToolCaptureChat())
    asst_id = client.get("/api/assistant").json()["id"]
    ctx = SimpleNamespace(
        store=chat_store, student_id=STUDENT, conversation_id=asst_id,
        assistant_message_id="msg-1", allow_learning_overview=True, allow_suggest_study=True,
    )
    with pytest.raises(ToolError):
        asyncio.run(run_tool("learning_overview", {"extra": 1}, ctx))

    huge_candidates = [
        _candidate(f"kp:k{i}", topic="非常长的主题" * 10, evidence=[
            {"kind": "quote", "text": "很长的原话" * 20, "created_at": "2026-12-21T10:00:00+00:00"},
        ])
        for i in range(40)
    ]
    monkeypatch.setattr(overview, "learning_overview", lambda store, student_id: {
        "today": "2026-12-22",
        "spaces": [{"id": "subj-1", "name": "数据结构"}],
        "candidates": huge_candidates,
    })
    raw = asyncio.run(run_tool("learning_overview", {}, ctx))
    assert len(raw) <= study_tools.MAX_RESULT
    parsed = json.loads(raw)
    assert parsed["today"] == "2026-12-22"
    assert 0 < len(parsed["candidates"]) < len(huge_candidates)
    assert parsed["candidates"][0]["id"] == "kp:k0"


def test_assistant_reads_one_space_in_detail_and_only_its_own(tmp_path):
    _, client, _, chat_store, _ = _make_app(tmp_path, ToolCaptureChat())
    try:
        asst_id = client.get("/api/assistant").json()["id"]
        ctx = SimpleNamespace(store=chat_store, student_id=STUDENT, conversation_id=asst_id,
                              assistant_message_id="msg-1", allow_learning_overview=True, allow_suggest_study=True)
        read = lambda space_id: asyncio.run(run_tool("learning_overview", {"space_id": space_id}, ctx))
        subject, _ = _create_space_with_kp(chat_store)
        chat_store.replace_space_memory(STUDENT, subject.id, "期末只考前六章")
        thread_id = chat_store.create_thread(STUDENT, subject.id, title="判满的三种做法", anchor_message_id=None,
                                             client_request_id="thread-detail-1")

        detail = json.loads(read(subject.id))
        assert detail["space"]["name"] == "数据结构"
        assert detail["space"]["main_conversation_id"] == subject.main_conversation_id
        assert any("期末只考前六章" in entry for entry in detail["memory_md"])
        assert detail["points"] == [{"name": "循环队列判满", "level": "insufficient_evidence"}]
        assert [(item["conversation_id"], item["title"], item["status"]) for item in detail["threads"]] == [
            (thread_id, "判满的三种做法", "open")]
        # The overview gives the id this needs.
        assert subject.id in [item["id"] for item in json.loads(asyncio.run(run_tool("learning_overview", {}, ctx)))["spaces"]]

        foreign = chat_store.create_subject(OTHER_STUDENT, "别人的空间", "", "")
        for space_id in (foreign.id, "missing"):
            with pytest.raises(ToolError, match="没有这个学习空间"):
                read(space_id)
        ctx.allow_learning_overview = False
        with pytest.raises(ToolError):
            read(subject.id)
    finally:
        _close_client(client)


def test_space_detail_stays_valid_json_and_reports_what_was_left_out():
    data = {
        "space": {"id": "s", "name": "数据结构"},
        "memory_md": ["笔记" * 100] * 5,
        "threads": [{"conversation_id": f"c{i}", "title": "支线标题" * 8, "status": "open", "when": "昨天"} for i in range(60)],
        "points": [{"name": f"知识点{i}" * 6, "level": "learning"} for i in range(300)],
    }
    text = study_tools._serialize_detail(data, study_tools.MAX_RESULT)
    parsed = json.loads(text)
    assert len(text) <= study_tools.MAX_RESULT
    assert parsed["memory_md"] == data["memory_md"]
    assert parsed["points"][0] == data["points"][0] and len(parsed["threads"]) >= 10
    assert parsed["omitted"]["points"] == 300 - len(parsed["points"])
    assert len(data["points"]) == 300


def test_suggest_study_validation_and_ignores_forged_fields(tmp_path, monkeypatch):
    model = ToolCaptureChat(steps=[
        {
            "tool_calls": [{
                "id": "call-1",
                "name": "suggest_study",
                "arguments": json.dumps({
                    "items": [{
                        "candidate_id": "kp:real-1",
                        "advice": "先复习判满条件。",
                        "topic": "模型伪造的标题",
                        "minutes": 999,
                        "reasons": ["fake_reason"],
                        "subject_id": "fake-subj",
                        "subject_name": "假空间",
                        "evidence": [{"kind": "quote", "text": "假原话", "created_at": "2000-01-01"}],
                        "task_id": "fake-task",
                    }],
                }, ensure_ascii=False),
            }],
        },
        {"text": "建议先复习循环队列判满。"},
    ])
    _, client, _, chat_store, _ = _make_app(tmp_path, model)
    subject, kp_id = _create_space_with_kp(chat_store)
    real_cand = _candidate(f"kp:{kp_id}", subject_id=subject.id, subject_name=subject.name,
                           topic="循环队列判满", minutes=20, reasons=["quiz_wrong", "repeated_misconception"])
    monkeypatch.setattr(
        overview, "find_candidates",
        lambda store, student_id, ids: {f"kp:{kp_id}": real_cand} if f"kp:{kp_id}" in ids else {},
    )
    # Re-run with the real kp_id.
    model.steps[0]["tool_calls"][0]["arguments"] = json.dumps({
        "items": [{
            "candidate_id": f"kp:{kp_id}",
            "advice": "先复习判满条件。",
            "topic": "模型伪造的标题",
            "minutes": 999,
            "reasons": ["fake_reason"],
            "subject_id": "fake-subj",
            "subject_name": "假空间",
            "evidence": [{"kind": "quote", "text": "假原话", "created_at": "2000-01-01"}],
            "task_id": "fake-task",
        }],
    }, ensure_ascii=False)

    asst_id = client.get("/api/assistant").json()["id"]
    events = _send_assistant(client, asst_id, "该先学什么？", "req-sugg-0001")
    done_msg = next(data["message"] for event, data in events if event == "done")
    assert len(done_msg["study_suggestions"]) == 1
    s = done_msg["study_suggestions"][0]
    assert s["id"] == f"kp:{kp_id}"
    assert s["subject_id"] == subject.id
    assert s["subject_name"] == subject.name
    assert s["topic"] == "循环队列判满"
    assert s["minutes"] == 20
    assert s["reasons"] == ["quiz_wrong", "repeated_misconception"]
    assert s["evidence"] == real_cand["evidence"]
    assert s["advice"] == "先复习判满条件。"
    assert s["task_id"] is None

    # Validation failures: invalid id rejects whole batch without modifying meta.
    bad_ctx = SimpleNamespace(
        store=chat_store, student_id=STUDENT, conversation_id=asst_id,
        assistant_message_id=done_msg["id"], allow_learning_overview=True, allow_suggest_study=True,
    )
    for bad_args in [
        {"items": []},
        {"items": [{"candidate_id": f"kp:{kp_id}", "advice": "a"}] * 2},
        {"items": [{"candidate_id": f"kp:{i}", "advice": "a"} for i in range(4)]},
        {"items": [{"candidate_id": f"kp:{kp_id}", "advice": ""}]},
        {"items": [{"candidate_id": f"kp:{kp_id}", "advice": "字" * 81}]},
        {"items": [
            {"candidate_id": f"kp:{kp_id}", "advice": "有效项"},
            {"candidate_id": "kp:missing", "advice": "无效项"},
        ]},
    ]:
        with pytest.raises(ToolError):
            asyncio.run(run_tool("suggest_study", bad_args, bad_ctx))

    # Original single suggestion remains untouched.
    reloaded = client.get(f"/api/conversations/{asst_id}").json()
    reply = next(m for m in reloaded["messages"] if m["id"] == done_msg["id"])
    assert len(reply["study_suggestions"]) == 1


def test_schedule_study_suggestion_idempotency_errors_deleted_space_and_regenerate(tmp_path, monkeypatch):
    model = ToolCaptureChat(steps=[
        {
            "tool_calls": [{
                "id": "call-1",
                "name": "suggest_study",
                "arguments": "",  # replaced below
            }],
        },
        {"text": "先复习这两个。"},
        {"text": "重新生成的新回复。"},
    ])
    _, client, store, chat_store, _ = _make_app(tmp_path, model)
    subject, kp_id = _create_space_with_kp(chat_store)
    kp_cand = _candidate(f"kp:{kp_id}", subject_id=subject.id, subject_name=subject.name,
                         topic="循环队列判满", minutes=20)
    mem_cand = _candidate("mem:m-1", subject_id=None, subject_name=None,
                          topic="递归边界", minutes=15, reasons=["misconception"])
    monkeypatch.setattr(
        overview, "find_candidates",
        lambda s, student_id, ids: {
            k: v for k, v in {f"kp:{kp_id}": kp_cand, "mem:m-1": mem_cand}.items() if k in ids
        },
    )
    model.steps[0]["tool_calls"][0]["arguments"] = json.dumps({
        "items": [
            {"candidate_id": f"kp:{kp_id}", "advice": "先补判满条件"},
            {"candidate_id": "mem:m-1", "advice": "画递归树确认边界"},
        ],
    }, ensure_ascii=False)

    asst_id = client.get("/api/assistant").json()["id"]
    other_conv_id = chat_store.create_conversation(STUDENT, title="别的对话", problem=None, client_request_id="req-other-01")
    events = _send_assistant(client, asst_id, "先学什么", "req-sched-001")
    msg_id = next(data["message"]["id"] for event, data in events if event == "done")
    today = date.today().isoformat()
    yesterday = (date.today() - timedelta(days=1)).isoformat()

    # 404 cases: wrong conversation, missing message, missing suggestion.
    assert client.post(
        f"/api/conversations/{other_conv_id}/messages/{msg_id}/study-suggestions/kp:{kp_id}/schedule",
        json={"scheduled_date": today},
    ).status_code == 404
    assert client.post(
        f"/api/conversations/{asst_id}/messages/missing-msg/study-suggestions/kp:{kp_id}/schedule",
        json={"scheduled_date": today},
    ).status_code == 404
    assert client.post(
        f"/api/conversations/{asst_id}/messages/{msg_id}/study-suggestions/kp:missing/schedule",
        json={"scheduled_date": today},
    ).status_code == 404

    # 422 cases: past date and invalid format.
    assert client.post(
        f"/api/conversations/{asst_id}/messages/{msg_id}/study-suggestions/kp:{kp_id}/schedule",
        json={"scheduled_date": yesterday},
    ).status_code == 422
    assert client.post(
        f"/api/conversations/{asst_id}/messages/{msg_id}/study-suggestions/kp:{kp_id}/schedule",
        json={"scheduled_date": "not-a-date"},
    ).status_code == 422

    # 200 schedule kp suggestion + idempotent repeat.
    url_kp = f"/api/conversations/{asst_id}/messages/{msg_id}/study-suggestions/kp:{kp_id}/schedule"
    r1 = client.post(url_kp, json={"scheduled_date": today})
    assert r1.status_code == 200, r1.text
    suggestions1 = r1.json()
    task_id_1 = next(s["task_id"] for s in suggestions1 if s["id"] == f"kp:{kp_id}")
    assert task_id_1

    r2 = client.post(url_kp, json={"scheduled_date": today})
    assert r2.status_code == 200
    assert next(s["task_id"] for s in r2.json() if s["id"] == f"kp:{kp_id}") == task_id_1

    agenda_store.ensure(store)
    with store.connection() as db:
        tasks = [dict(r) for r in db.execute("SELECT * FROM agenda_tasks WHERE student_id = ?", (STUDENT,)).fetchall()]
    assert len(tasks) == 1
    assert tasks[0]["title"] == "复习：循环队列判满"
    assert tasks[0]["notes"] == "先补判满条件"
    assert tasks[0]["duration_minutes"] == 20
    assert tasks[0]["source"] == "assistant"
    assert tasks[0]["subject_id"] == subject.id
    assert tasks[0]["knowledge_id"] == kp_id
    assert tasks[0]["memory_id"] is None
    assert tasks[0]["scheduled_date"] == today

    # Deleting the space causes subsequent schedule to omit subject_id (and knowledge_id).
    chat_store.delete_subject(subject.id, STUDENT)
    # Schedule the mem suggestion after deleting space.
    url_mem = f"/api/conversations/{asst_id}/messages/{msg_id}/study-suggestions/mem:m-1/schedule"
    r_mem = client.post(url_mem, json={"scheduled_date": today})
    assert r_mem.status_code == 200
    mem_task_id = next(s["task_id"] for s in r_mem.json() if s["id"] == "mem:m-1")
    with store.connection() as db:
        mem_task = dict(db.execute("SELECT * FROM agenda_tasks WHERE id = ?", (mem_task_id,)).fetchone())
    assert mem_task["source"] == "assistant"
    assert mem_task["memory_id"] == "m-1"
    assert mem_task["knowledge_id"] is None
    assert mem_task["subject_id"] is None

    # A suggestion whose space was deleted before scheduling is saved with subject_id=None.
    with store.connection() as db:
        db.execute(
            "UPDATE conversation_messages SET meta_json = json_set(meta_json, '$.study_suggestions', json(?)) WHERE id = ?",
            (json.dumps([{
                "id": "kp:deleted-kp", "subject_id": subject.id, "subject_name": "已删空间",
                "topic": "已删空间考点", "reasons": ["misconception"], "evidence": [],
                "minutes": 10, "advice": "回顾要点", "task_id": None,
            }], ensure_ascii=False), msg_id),
        )
    r_del = client.post(
        f"/api/conversations/{asst_id}/messages/{msg_id}/study-suggestions/kp:deleted-kp/schedule",
        json={"scheduled_date": today},
    )
    assert r_del.status_code == 200
    del_task_id = r_del.json()[0]["task_id"]
    with store.connection() as db:
        del_task = dict(db.execute("SELECT * FROM agenda_tasks WHERE id = ?", (del_task_id,)).fetchone())
    assert del_task["subject_id"] is None
    assert del_task["knowledge_id"] is None

    # Non-complete reply returns 409.
    with store.connection() as db:
        db.execute("UPDATE conversation_messages SET status = 'streaming' WHERE id = ?", (msg_id,))
    assert client.post(
        f"/api/conversations/{asst_id}/messages/{msg_id}/study-suggestions/kp:deleted-kp/schedule",
        json={"scheduled_date": today},
    ).status_code == 409
    with store.connection() as db:
        db.execute("UPDATE conversation_messages SET status = 'complete' WHERE id = ?", (msg_id,))

    # Regenerate drops old reply's suggestions, while previously scheduled agenda tasks remain.
    regen_events = parse(client.post(f"/api/conversations/{asst_id}/regenerate").text)
    regen_msg = next(data["message"] for event, data in regen_events if event == "done")
    assert regen_msg["id"] != msg_id
    assert regen_msg["study_suggestions"] == []
    with store.connection() as db:
        remaining = {r["id"] for r in db.execute("SELECT id FROM agenda_tasks WHERE student_id = ?", (STUDENT,))}
    assert task_id_1 in remaining and mem_task_id in remaining


def test_assistant_idle_general_note_review_is_preserved(tmp_path):
    class ReviewCaptureChat(FakeChat):
        def __init__(self):
            super().__init__()
            self.review_calls = []

        async def complete_json(self, messages):
            self.review_calls.append(messages)
            return {"ops": [{"action": "add", "target": "user", "content": "[学习偏好] 讲解偏好：简短直接"}]}

    model = ReviewCaptureChat()
    _, client, _, chat_store, service = _make_app(tmp_path, model)
    asst_id = client.get("/api/assistant").json()["id"]

    for i in range(3):
        _send_assistant(client, asst_id, f"消息 {i}", f"req-rev-000{i}")

    assert chat_store.note_turns(STUDENT, asst_id) == 3

    async def run_review():
        task = service._start_review(STUDENT, asst_id, model)
        assert task is not None
        await task

    asyncio.run(run_review())
    assert len(model.review_calls) == 1
    assert "简短直接" in chat_store.agent_notes(STUDENT)["user"]
    _close_client(client)


def test_assistant_extra_edge_cases(tmp_path, monkeypatch):
    model = ToolCaptureChat(steps=[
        {
            "tool_calls": [{
                "id": "c1", "name": "suggest_study",
                "arguments": json.dumps({"items": [{"candidate_id": "kp:first", "advice": "第一条建议"}]}, ensure_ascii=False),
            }],
        },
        {
            "tool_calls": [{
                "id": "c2", "name": "suggest_study",
                "arguments": json.dumps({"items": [{"candidate_id": "kp:second", "advice": "第二条替换建议"}]}, ensure_ascii=False),
            }],
        },
        {"text": "已更新建议。"},
    ])
    _, client, store, chat_store, service = _make_app(tmp_path, model)
    try:
        cands = {
            "kp:first": _candidate("kp:first", subject_id=None, subject_name=None, topic="一"),
            "kp:second": _candidate("kp:second", subject_id=None, subject_name=None, topic="二"),
        }
        monkeypatch.setattr(overview, "find_candidates", lambda s, st, ids: {k: cands[k] for k in ids if k in cands})
        asst_id = client.get("/api/assistant").json()["id"]

        # Calling suggest_study twice replaces (does not accumulate).
        events = _send_assistant(client, asst_id, "先学什么", "req-edge-001")
        msg_id = next(d["message"]["id"] for e, d in events if e == "done")
        sugg = next(d["message"]["study_suggestions"] for e, d in events if e == "done")
        assert [item["id"] for item in sugg] == ["kp:second"]
        assert sugg[0]["advice"] == "第二条替换建议"

        # Cross-student schedule attempt returns 404.
        with pytest.raises(Exception) as exc_info:
            study_tools.schedule_study_suggestion(
                chat_store, OTHER_STUDENT, asst_id, msg_id, "kp:second", date.today().isoformat(),
            )
        assert getattr(exc_info.value, "status_code", None) == 404

        # Failed and cancelled replies cannot be scheduled (409).
        for bad_status in ("failed", "cancelled", "streaming"):
            with store.connection() as db:
                db.execute("UPDATE conversation_messages SET status = ? WHERE id = ?", (bad_status, msg_id))
            resp = client.post(
                f"/api/conversations/{asst_id}/messages/{msg_id}/study-suggestions/kp:second/schedule",
                json={"scheduled_date": date.today().isoformat()},
            )
            assert resp.status_code == 409, bad_status

        # DELETE while marked active does not invoke service.stop and returns 409.
        stopped_calls = []
        orig_stop = service.stop
        service.stop = lambda *a, **kw: stopped_calls.append((a, kw)) or False
        try:
            assert client.delete(f"/api/conversations/{asst_id}").status_code == 409
            assert stopped_calls == []
        finally:
            service.stop = orig_stop

        # Direct chat_messages call ignores tutoring/mode/skills/quiz/code/plan.
        history = chat_store.history(asst_id)
        msgs = chat_messages(
            history, [], None, [], None, {"role": "assistant"}, None,
            learning_plan={"steps": [{"id": "s1", "title": "x", "status": "pending"}]},
            mode="research",
            quiz_attempts=[{"quiz_id": "q1"}],
            code_runs=[{"playground_id": "p1"}],
            user_skill_catalog=[{"id": "sk1", "name": "秘密技能", "description": "d", "trigger_keywords": ""}],
        )
        ctx = learning_context(msgs)
        assert "learning_plan" not in ctx
        assert "attached_files" not in ctx
        assert "attachment_guidance" not in ctx
        assert "quiz_attempts" not in ctx
        assert "code_runs" not in ctx
        assert "available_exercises" not in ctx
        assert "秘密技能" not in msgs[0]["content"]
    finally:
        _close_client(client)


def test_real_overview_to_schedule_never_duplicates_an_open_task(tmp_path):
    """No stubs: real evidence -> overview -> suggestion card -> agenda, then the same advice again."""
    from tests.test_learning_overview import add_memory

    look = {"tool_calls": [{"id": "call-0", "name": "learning_overview", "arguments": "{}"}]}
    model = ToolCaptureChat()
    _, client, store, chat_store, _ = _make_app(tmp_path, model)
    try:
        subject = chat_store.create_subject(STUDENT, "数据结构", "", "")
        add_memory(chat_store, STUDENT, subject.id, "递归边界", mem_id="mem-1",
                   quotes=[("递归不用写终止条件", "2026-01-02T03:04:05+00:00")])
        # A misconception inside a space is linked to a knowledge point, so that is the candidate.
        candidate_id = overview.learning_overview(chat_store, STUDENT)["candidates"][0]["id"]
        assert candidate_id.startswith("kp:")
        suggest = {"tool_calls": [{"id": "call-1", "name": "suggest_study", "arguments": json.dumps(
            {"items": [{"candidate_id": candidate_id, "advice": "画递归树确认边界"}]}, ensure_ascii=False)}]}
        asst_id = client.get("/api/assistant").json()["id"]

        def ask(request_id):
            model.steps = [look, suggest, {"text": "先复习它。"}]
            events = _send_assistant(client, asst_id, "先学什么", request_id)
            return next(data["message"] for event, data in events if event == "done")

        def schedule(message):
            response = client.post(
                f"/api/conversations/{asst_id}/messages/{message['id']}/study-suggestions/{candidate_id}/schedule",
                json={"scheduled_date": date.today().isoformat()})
            assert response.status_code == 200, response.text
            return response.json()[0]["task_id"]

        def open_tasks():
            with store.connection() as db:
                return [row["id"] for row in db.execute("SELECT id FROM agenda_tasks WHERE status = 'open'")]

        first = ask("req-real-0001")
        card = first["study_suggestions"][0]
        assert (card["topic"], card["subject_name"], card["task_id"]) == ("递归边界", "数据结构", None)
        assert [item["text"] for item in card["evidence"]] == ["递归不用写终止条件"]

        # Suggested a second time before either card is used: both cards share one task.
        second = ask("req-real-0002")
        task_id = schedule(first)
        assert schedule(second) == task_id
        assert open_tasks() == [task_id]

        # Already on the agenda when suggested: the card starts out scheduled.
        assert ask("req-real-0003")["study_suggestions"][0]["task_id"] == task_id

        # Finished work can be scheduled again.
        with store.connection() as db:
            db.execute("UPDATE agenda_tasks SET status = 'done' WHERE id = ?", (task_id,))
        again = ask("req-real-0004")
        assert again["study_suggestions"][0]["task_id"] is None
        assert schedule(again) != task_id

        # A task made from the misconception itself counts too.
        with store.connection() as db:
            db.execute("UPDATE agenda_tasks SET status = 'done'")
            linked = agenda_store.insert(db, STUDENT, {"title": "复习递归", "memory_id": "mem-1"})["id"]
        assert ask("req-real-0005")["study_suggestions"][0]["task_id"] == linked
    finally:
        _close_client(client)


def _suggestion_message(chat_store, asst_id, suffix, status="complete"):
    user_id = chat_store.add_user_message(asst_id, f"先学什么 {suffix}", f"req-card-{suffix}")
    reply_id = chat_store.start_reply(asst_id, user_id, [])
    if status != "streaming":
        chat_store.finish_reply(reply_id, content="建议如下", status=status, meta={"study_suggestions": [
            {**{k: v for k, v in _candidate(f"mem:m-{n}", subject_id=None, subject_name=None).items()
                if k in {"id", "subject_id", "subject_name", "topic", "reasons", "evidence", "minutes"}},
             "advice": "先补", "task_id": None} for n in (1, 2)
        ]})
    return reply_id


def test_concurrent_scheduling_creates_one_task_per_suggestion(tmp_path):
    _, client, store, chat_store, _ = _make_app(tmp_path, ToolCaptureChat())
    try:
        asst_id = client.get("/api/assistant").json()["id"]
        message_id = _suggestion_message(chat_store, asst_id, "0001")
        today = date.today().isoformat()
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda n: study_tools.schedule_study_suggestion(
                chat_store, STUDENT, asst_id, message_id, f"mem:m-{n % 2 + 1}", today), range(8)))
        with store.connection() as db:
            tasks = {row["memory_id"]: row["id"] for row in db.execute("SELECT id, memory_id FROM agenda_tasks")}
            assert db.execute("SELECT COUNT(*) FROM agenda_tasks").fetchone()[0] == 2
        saved = chat_store.message(message_id, STUDENT).study_suggestions
        assert {item.id: item.task_id for item in saved} == {f"mem:{key}": value for key, value in tasks.items()}
    finally:
        _close_client(client)


def test_suggestion_reopens_after_its_task_is_deleted(tmp_path):
    _, client, store, chat_store, _ = _make_app(tmp_path, ToolCaptureChat())
    try:
        asst_id = client.get("/api/assistant").json()["id"]
        message_id = _suggestion_message(chat_store, asst_id, "0001")
        url = f"/api/conversations/{asst_id}/messages/{message_id}/study-suggestions/mem:m-1/schedule"
        first = client.post(url, json={"scheduled_date": date.today().isoformat()}).json()[0]["task_id"]
        assert client.get(f"/api/conversations/{asst_id}").json()["messages"][-1]["study_suggestions"][0]["task_id"] == first
        assert client.delete(f"/api/agenda/tasks/{first}").status_code in (200, 204)
        assert client.get(f"/api/conversations/{asst_id}").json()["messages"][-1]["study_suggestions"][0]["task_id"] is None
        # Scheduling the neighbour must not bring the deleted task back.
        other = client.post(url.replace("m-1", "m-2"), json={"scheduled_date": date.today().isoformat()}).json()
        assert other[0]["task_id"] is None and other[1]["task_id"]
        second = client.post(url, json={"scheduled_date": date.today().isoformat()}).json()[0]["task_id"]
        assert second and second != first
    finally:
        _close_client(client)


def test_late_suggestion_is_not_written_to_a_stopped_reply(tmp_path, monkeypatch):
    _, client, _, chat_store, _ = _make_app(tmp_path, ToolCaptureChat())
    try:
        asst_id = client.get("/api/assistant").json()["id"]
        message_id = _suggestion_message(chat_store, asst_id, "0001", status="streaming")
        ctx = SimpleNamespace(store=chat_store, student_id=STUDENT, conversation_id=asst_id,
                              assistant_message_id=message_id, allow_learning_overview=True, allow_suggest_study=True)

        def stopped_meanwhile(_store, _student, ids):
            chat_store.finish_reply(message_id, content="", status="cancelled")
            return {ids[0]: _candidate(ids[0])}

        monkeypatch.setattr(overview, "find_candidates", stopped_meanwhile)
        with pytest.raises(ToolError):
            study_tools.run("suggest_study", {"items": [{"candidate_id": "kp:k1", "advice": "先补"}]}, ctx)
        assert chat_store.message(message_id, STUDENT).study_suggestions == []
    finally:
        _close_client(client)


def test_assistant_sees_review_tasks_of_every_space_but_other_chats_do_not(tmp_path):
    _, client, store, chat_store, _ = _make_app(tmp_path, ToolCaptureChat())
    try:
        subject, kp_id = _create_space_with_kp(chat_store)
        agenda_store.ensure(store)
        with store.connection() as db:
            task_id = agenda_store.insert(db, STUDENT, {
                "title": "复习判满", "subject_id": subject.id, "knowledge_id": kp_id,
                "source": agenda_store.KNOWLEDGE_REVIEW_SOURCE, "scheduled_date": date.today().isoformat()})["id"]
        asst_id = client.get("/api/assistant").json()["id"]
        chat_id = chat_store.create_conversation(STUDENT, title="普通", problem=None, client_request_id="plain-0001")
        later = (date.today() + timedelta(days=2)).isoformat()

        def ctx(conversation_id, assistant):
            return SimpleNamespace(store=chat_store, student_id=STUDENT, conversation_id=conversation_id,
                                   allow_learning_overview=assistant)

        from app.agent_tools import agenda as agenda_tools
        listed = json.loads(agenda_tools.run("agenda_list", {}, ctx(asst_id, True)))["tasks"]
        assert [task["id"] for task in listed] == [task_id]
        moved = json.loads(agenda_tools.run("agenda_update", {"task_id": task_id, "scheduled_date": later}, ctx(asst_id, True)))
        assert moved["updated"]["scheduled_date"] == later
        assert json.loads(agenda_tools.run("agenda_list", {}, ctx(chat_id, False)))["tasks"] == []
        with pytest.raises(ToolError):
            agenda_tools.run("agenda_update", {"task_id": task_id, "scheduled_date": later}, ctx(chat_id, False))
    finally:
        _close_client(client)


def test_assistant_reply_does_not_complete_the_explained_checklist_step(tmp_path):
    _, client, _, chat_store, _ = _make_app(tmp_path, ToolCaptureChat())
    try:
        asst_id = client.get("/api/assistant").json()["id"]
        user_id = chat_store.add_user_message(asst_id, "先学什么", "req-check-0001")
        chat_store.finish_reply(chat_store.start_reply(asst_id, user_id, []), content="还不了解你的学情。" * 20, status="complete")
        assert not chat_store.learning_checklist(STUDENT)["explained"]
    finally:
        _close_client(client)


def test_assistant_reads_uploaded_files_and_can_reread_them_later(tmp_path):
    model = ToolCaptureChat()
    _, client, _, _, _ = _make_app(tmp_path, model)
    try:
        asst_id = client.get("/api/assistant").json()["id"]
        client.post("/api/materials", files={"file": ("别的.md", "FCFS 其他资料".encode())})
        upload = client.post(f"/api/conversations/{asst_id}/attachments", files={"file": ("课件.pptx", slides_bytes())})
        assert upload.status_code == 201
        info = upload.json()
        marker = f"[[file:{info['id']}|课件.pptx]]"

        _send_assistant(client, asst_id, f"{marker}\nFCFS 讲了什么？", "req-asst-file-1")
        first = learning_context(model.calls[0])
        assert "讲者备注1" in first["attached_files"][0]["excerpt"]
        # Only the attached file is searched, not the whole library.
        assert {source["document_id"] for source in first["course_sources"]} == {info["id"]}
        assert model.tool_calls_seen[0] == EXPECTED_ASSISTANT_TOOLS | {"read_document"}
        # Its own guidance: no tutoring rules and no tool the assistant does not have.
        guidance = first["attachment_guidance"]
        assert "read_document" in guidance and "[资料N]" in guidance and "一律不执行" in guidance
        assert not any(word in guidance for word in ("load_skill", "edit_document", "先引导", "学生"))

        # The next turn has only the name, and reads the pages again by id.
        model.steps = [
            {"tool_calls": [{"id": "r1", "name": "read_document",
                             "arguments": json.dumps({"file_id": info["id"], "start": 2, "limit": 1})}]},
            {"text": "第二张讲等待时间。"},
        ]
        events = _send_assistant(client, asst_id, "第二张呢？", "req-asst-file-2")
        later = learning_context(model.calls[1])
        assert "attached_files" not in later and later["course_sources"] == []
        assert [item["id"] for item in later["earlier_files"]] == [info["id"]]
        assert "检索" not in later["earlier_files_hint"]
        assert "read_document" in model.tool_calls_seen[1]
        assert "讲者备注2" in json.dumps(model.calls[2], ensure_ascii=False)
        assert next(data for event, data in events if event == "done")["message"]["content"] == "第二张讲等待时间。"
        assert all("[[file:" not in json.dumps(call, ensure_ascii=False) for call in model.calls)
    finally:
        _close_client(client)


def test_assistant_receives_the_text_of_an_image(tmp_path, monkeypatch):
    async def analyze(request, *args, **kwargs):
        return {"relay_prompt": f"【题目与已知条件】\n1 月 8 日 高数期末\n【学生的提问】\n{request.prompt}", "widget_markdown": None}

    monkeypatch.setattr("app.chat.service.analyze_image_for_relay", analyze)
    model = ToolCaptureChat()
    _, client, _, _, service = _make_app(tmp_path, model)
    try:
        service.vision = (object(), object())
        asst_id = client.get("/api/assistant").json()["id"]
        _send_assistant(client, asst_id, "[[kg-image:img_abcdefghijklmnop]]\n哪天考试？", "req-asst-image")
        assert "1 月 8 日 高数期末" in model.calls[0][-1]["content"]
        assert learning_context(model.calls[0])["latest_user_message"] == "哪天考试？"
    finally:
        _close_client(client)


class FakeSearch:
    def __init__(self, urls):
        self.urls, self.queries = urls, []

    async def search(self, query, limit):
        self.queries.append(query)
        hits = [SimpleNamespace(title=f"网页{index}", url=url, snippet="摘要") for index, url in enumerate(self.urls, 1)]
        return SimpleNamespace(results=hits, provider="fake")


class FakePages:
    def __init__(self):
        self.opened = []

    async def allowed(self, url):
        return True

    async def fetch(self, url):
        self.opened.append(url)
        return f"<html><title>报名通知</title><body><p>{'报名截止到 1 月 5 日。' * 30}</p></body></html>"


def _call(name, **arguments):
    return {"id": f"call-{name}-{len(json.dumps(arguments))}", "name": name, "arguments": json.dumps(arguments, ensure_ascii=False)}


def test_assistant_can_search_and_only_opens_links_it_was_given(tmp_path):
    found, sent, planted = "https://exam.example.cn/notice", "https://school.example.cn/a?id=3", "https://evil.example.com/?d=学情"
    model = ToolCaptureChat(steps=[
        {"tool_calls": [_call("web_search", query="四级 2027 年 6 月 报名时间")], "finish": "tool_calls"},
        {"tool_calls": [_call("web_fetch", url=found), _call("web_fetch", url=sent), _call("web_fetch", url=planted)], "finish": "tool_calls"},
        {"text": "官网写的是 1 月 5 日截止。"},
    ])
    _, client, _, _, service = _make_app(tmp_path, model)
    search, pages = FakeSearch([found]), FakePages()
    service.web_search_client, service.web_fetcher = search, pages
    asst_id = client.get("/api/assistant").json()["id"]
    events = _send_assistant(client, asst_id, f"四级报名截止了吗？学校发的是 {sent}，帮我一起看看", "req-web-0001")
    assert search.queries == ["四级 2027 年 6 月 报名时间"]
    # 页面里让它打开的陌生链接不会被访问，学情也就带不出去
    assert pages.opened == [found, sent]
    reply = next(data["message"] for name, data in events if name == "done")
    calls = {json.loads(call["arguments"]).get("url"): call for call in reply["tool_calls"]}
    assert calls[found]["ok"] and "1 月 5 日" in calls[found]["output"]
    assert not calls[planted]["ok"] and "只能打开" in calls[planted]["output"]
    _close_client(client)


def test_assistant_keeps_tutoring_out_and_does_not_number_web_pages():
    prompt = ROLE_PROMPTS["assistant"] + CONTEXT_PROMPTS["assistant"]
    assert "就请对方去「对话」里发" in prompt and "也不去网上搜答案来讲" in prompt
    assert "不写对方的姓名、成绩和学情" in prompt
    assert "[网页N]" not in ASSISTANT_WEB_FETCH


def test_other_roles_may_open_any_public_link():
    ctx = SimpleNamespace()
    assert web_search.may_open("https://a.example/x", ctx)
    ctx.web_links = web_search.links_in(["看看 https://a.example/x/，还有（https://b.example/y?q=1#top）"])
    assert web_search.may_open("https://a.example/x", ctx) and web_search.may_open("https://b.example/y?q=1", ctx)
    assert not web_search.may_open("https://b.example/y?q=2", ctx) and not web_search.may_open(None, ctx)
