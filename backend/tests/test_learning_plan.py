"""Learning plan persistence, normalization, learner controls and streamed integration."""

import json

import pytest
from fastapi.testclient import TestClient

from app.agent_tools import DEFINITIONS
from app.chat.agent import validate_analysis
from app.chat.plan import PlanStore, brief
from app.chat.service import Generation
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_agenda_tools import STUDENT, call, ctx_for
from tests.test_chat import FakeChat, context_of, send


def step(title, status="pending", **kwargs):
    return {"title": title, "status": status, **kwargs}


def test_replace_matches_ids_and_exact_titles_and_preserves_version_on_noop(tmp_path):
    ctx, store = ctx_for(tmp_path)
    plans = PlanStore(store)
    assert plans.read(ctx.conversation_id, STUDENT) == {
        "conversation_id": ctx.conversation_id, "version": 0, "steps": [],
        "completed_at": None, "updated_at": None,
    }
    first = call("update_plan", {"steps": [step("例子"), step("自测")]}, ctx)["plan"]
    a, b = first["steps"]
    second = call("update_plan", {"steps": [step("改名", id=a["id"]), step("自测"), step("变式")]}, ctx)["plan"]
    assert [s["id"] for s in second["steps"]][:2] == [a["id"], b["id"]]
    assert second["version"] == 2
    no_op = call("update_plan", {"steps": [step(s["title"], id=s["id"]) for s in second["steps"]]}, ctx)["plan"]
    assert no_op == second
    replaced = call("update_plan", {"steps": [step("独立主题")]}, ctx)["plan"]
    assert len(replaced["steps"]) == 1 and replaced["steps"][0]["id"] not in {a["id"], b["id"]}
    # A new instance reads durable data; no internal sequence marker leaks to clients.
    assert PlanStore(store).read(ctx.conversation_id, STUDENT) == replaced


def test_normalization_and_completion_metadata(tmp_path):
    ctx, store = ctx_for(tmp_path)
    user = store.add_user_message(ctx.conversation_id, "开始", "req-start-01")
    assistant = store.start_reply(ctx.conversation_id, user, [])
    ctx.user_message_id, ctx.assistant_message_id = user, assistant
    result = call("update_plan", {"steps": [step("A", "in_progress"), step("B", "in_progress")]}, ctx)
    assert [s["status"] for s in result["plan"]["steps"]] == ["in_progress", "pending"]
    assert result["rejected_changes"]
    done = call("update_plan", {"steps": [step("A", "done"), step("B", "skipped")]}, ctx)["plan"]
    assert done["completed_at"] and done["steps"][0]["completed_message_id"] == assistant
    assert store.message(assistant, STUDENT).plan_changes
    refused = call("update_plan", {"steps": [step("A", "pending"), step("B", "skipped")]}, ctx)
    assert refused["plan"]["steps"][0]["status"] == "done" and refused["rejected_changes"]
    assert refused["plan"]["completed_at"] == done["completed_at"]
    reopened = PlanStore(store).user_action(ctx.conversation_id, STUDENT, "add", title="C")
    assert reopened["completed_at"] is None
    assert brief(done)["progress"] == "2/2"


def test_explain_step_reaches_done_without_awaiting_learner(tmp_path):
    ctx, _store = ctx_for(tmp_path)
    started = call("update_plan", {"steps": [step("讲栈", "in_progress"), step("对比")]}, ctx)["plan"]
    assert [s["status"] for s in started["steps"]] == ["in_progress", "pending"]
    finished = call("update_plan", {"steps": [step("讲栈", "done"), step("对比", "in_progress")]}, ctx)
    assert [s["status"] for s in finished["plan"]["steps"]] == ["done", "in_progress"]
    assert finished["rejected_changes"] == []


def test_plan_prompts_drop_the_answer_gate():
    from app.chat.prompts.common import _LEARNING_CONTEXT
    from app.chat.prompts.thread_worker import THREAD_ROLE_PROMPT
    from app.chat.skills import WIDGET_SCHEMA_GUIDE, builtin_skills
    skills = builtin_skills.catalog()
    deep, practice, notes = (skills[key].body() for key in ("deep_explain", "socratic_practice", "study_note_builder"))
    desc = next(item["function"]["description"] for item in DEFINITIONS if item["function"]["name"] == "update_plan")
    for text in (_LEARNING_CONTEXT, THREAD_ROLE_PROMPT, deep, notes, desc):
        assert "答对后才" not in text and "答对才" not in text
        assert "讲完不等于学会" not in text and "AI 讲完不算完成" not in text
    assert "没说没懂" in _LEARNING_CONTEXT and "不要为检验理解出题" in _LEARNING_CONTEXT
    assert "不能回退 done" in _LEARNING_CONTEXT and "最多一个" in _LEARNING_CONTEXT
    assert "不预填没讲到的" in _LEARNING_CONTEXT and "不用 agenda 工具代替" in _LEARNING_CONTEXT
    assert "刚讲完的先留在 in_progress" in desc and "刚讲完的先留在 in_progress" in _LEARNING_CONTEXT
    assert "标 done" in THREAD_ROLE_PROMPT
    assert "needs_user=true" in practice and "答对" not in practice
    assert "学习者答对后系统会自动把该步骤标为完成" in WIDGET_SCHEMA_GUIDE


def test_waiting_requires_new_user_after_entry_not_another_tool_call(tmp_path):
    ctx, store = ctx_for(tmp_path)
    first = store.add_user_message(ctx.conversation_id, "开始", "req-wait-01")
    ctx.user_message_id = first
    waiting = call("update_plan", {"steps": [step("自测", "awaiting_learner", note="先进还是后进？")]}, ctx)
    assert "_awaiting_seq" not in waiting["plan"]["steps"][0]
    blocked = call("update_plan", {"steps": [step("自测", "done")]}, ctx)
    assert blocked["plan"]["steps"][0]["status"] == "awaiting_learner"
    assert blocked["rejected_changes"]
    second = store.add_user_message(ctx.conversation_id, "后进先出", "req-wait-02")
    # Later queued input cannot unlock a tool call belonging to an earlier user turn.
    assert call("update_plan", {"steps": [step("自测", "done")]}, ctx)["rejected_changes"]
    ctx.user_message_id = second
    assert call("update_plan", {"steps": [step("自测", "done")]}, ctx)["plan"]["steps"][0]["status"] == "done"


@pytest.mark.parametrize("items", [[], [step("x")] * 9, [step("")], [step("x" * 61)],
                                  [step("x", "completed")], [step("x", note="x" * 121)],
                                  [step("x", thread_id={})]])
def test_invalid_tool_parameters_are_rejected(tmp_path, items):
    ctx, store = ctx_for(tmp_path)
    with pytest.raises(ValueError):
        PlanStore(store).update(ctx.conversation_id, STUDENT, items)
    assert PlanStore(store).read(ctx.conversation_id, STUDENT)["version"] == 0


def test_thread_id_scope_validation_and_resolved_sync(tmp_path):
    ctx, store = ctx_for(tmp_path)
    subject = store.conversation_subject(ctx.conversation_id)
    other = store.create_subject("someone-else", "other", "", "")
    elsewhere = store.create_subject(STUDENT, "different", "", "")

    def thread(student, space, request):
        return store.create_thread(student, space.id, title="练习", anchor_message_id=None, client_request_id=request)

    good = thread(STUDENT, subject, "thread-good")
    foreign = thread("someone-else", other, "thread-foreign")
    wrong_space = thread(STUDENT, elsewhere, "thread-space")
    result = call("update_plan", {"steps": [step("A", thread_id=good), step("B", thread_id=foreign),
                                           step("C", thread_id=wrong_space), step("D", thread_id=ctx.conversation_id)]}, ctx)
    assert [s["thread_id"] for s in result["plan"]["steps"]] == [good, None, None, None]
    assert len(result["rejected_changes"]) == 3
    resolution = store.resolve_thread(good, STUDENT, "解决", "已完成。通过自测。", [])
    synced = PlanStore(store).read(ctx.conversation_id, STUDENT)
    assert synced["steps"][0]["status"] == "done"
    assert synced["steps"][0]["completed_message_id"] == resolution["message_id"]
    assert synced["version"] == result["plan"]["version"] + 1
    assert PlanStore(store).read(ctx.conversation_id, STUDENT) == synced
    # A one-time resolution sync must not undo a later explicit learner reset.
    PlanStore(store).user_action(ctx.conversation_id, STUDENT, "patch", synced["steps"][0]["id"], status="pending")
    assert PlanStore(store).read(ctx.conversation_id, STUDENT)["steps"][0]["status"] == "pending"
    with pytest.raises(LookupError):
        PlanStore(store).read(ctx.conversation_id, "someone-else")


def test_rest_user_controls_while_busy_and_once_only_context_events(tmp_path):
    model = FakeChat()
    app = create_app(isolated_settings(tmp_path), chat_model=model)
    with TestClient(app) as client:
        cid = client.post("/api/conversations", json={}).json()["id"]
        root = f"/api/conversations/{cid}/plan"
        assert client.get(root).json()["version"] == 0
        service = app.state.chat_service
        service.active[cid] = Generation(cid, "user", "assistant")
        added = client.post(root + "/steps", json={"title": "自测"}).json()
        sid = added["steps"][0]["id"]
        for status in ("done", "pending", "skipped"):
            response = client.patch(root + f"/steps/{sid}", json={"status": status, "title": "练习"})
            assert response.status_code == 200
            assert response.json()["steps"][0]["status"] == status
        assert response.json()["completed_at"]
        assert client.patch(root + f"/steps/{sid}", json={"status": "in_progress"}).status_code == 422
        assert client.patch(root + "/steps/missing", json={"status": "done"}).status_code == 404
        del service.active[cid]
        send(client, cid, "继续", "req-events-01")
        first = context_of(model.calls[0])
        assert first["learning_plan"]["steps"][0]["status"] == "skipped"
        assert len(first["plan_user_events"]) == 4
        # Reads must not consume learner events; subsequent model turns consume exactly once.
        send(client, cid, "继续", "req-events-02")
        assert "plan_user_events" not in context_of(model.calls[1])
        assert client.delete(root + f"/steps/{sid}").json()["steps"] == []
        assert client.delete(root + f"/steps/{sid}").status_code == 404
        client.post(root + "/steps", json={"title": "变式"})
        cleared = client.delete(root).json()
        assert cleared["steps"] == [] and cleared["completed_at"] is None and cleared["version"] > added["version"]
        send(client, cid, "新话题", "req-events-03")
        assert "learning_plan" not in context_of(model.calls[2])
        assert "清空" in context_of(model.calls[2])["plan_user_events"][-1]

        foreign = service.store.create_conversation("other", title=None, problem=None, client_request_id=None)
        for target in (foreign, "missing"):
            path = f"/api/conversations/{target}/plan"
            for method, suffix, body in [("GET", "", None), ("POST", "/steps", {"title": "x"}),
                                         ("PATCH", "/steps/x", {"status": "done"}),
                                         ("DELETE", "/steps/x", None), ("DELETE", "", None)]:
                assert client.request(method, path + suffix, json=body).status_code == 404


class PlanningChat(FakeChat):
    async def stream(self, messages, tools=None):
        self.calls.append(messages)
        self.tool_names = {t["function"]["name"] for t in tools or []}
        if len(self.calls) == 1:
            yield "tool_calls", [{"id": "plan-tool", "name": "update_plan", "arguments": json.dumps(
                {"steps": [step("理解栈", "awaiting_learner", note="栈的出入顺序是什么？"), step("变式练习")]}, ensure_ascii=False)}]
            yield "finish", "tool_calls"
        else:
            yield "text", "栈的出入顺序是什么？"
            yield "finish", "stop"


def test_tool_sse_message_metadata_and_next_turn_volatile_context(tmp_path):
    model = PlanningChat()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        cid = client.post("/api/conversations", json={}).json()["id"]
        events = send(client, cid, "解释栈", "req-plan-01")
        plan_events = [p for name, p in events if name == "plan"]
        assert len(plan_events) == 1 and plan_events[0]["version"] == 1
        done = next(p["message"] for name, p in events if name == "done")
        assert done["plan_changes"][0]["to"] == "awaiting_learner"
        stored = client.get(f"/api/conversations/{cid}").json()["messages"][-1]
        assert stored["plan_changes"] == done["plan_changes"]
        assert client.get(f"/api/conversations/{cid}/plan").json() == plan_events[0]
        send(client, cid, "后进先出", "req-plan-02")
        assert context_of(model.calls[2])["learning_plan"]["progress"] == "0/2"
        assert model.calls[0][:2] == model.calls[2][:2]  # stable prefix unchanged
        volatile = [json.loads(m["content"])["turn_context"] for m in model.calls[2]
                    if m["role"] == "system" and m["content"].startswith('{"turn_context"')]
        assert volatile[0]["learning_plan"]["steps"][0]["id"] == plan_events[0]["steps"][0]["id"]
    assert "update_plan" in model.tool_names and "plan_steps" not in model.tool_names
    assert "plan_steps" not in {t["function"]["name"] for t in DEFINITIONS}


def test_analysis_validates_exact_evidence_and_only_waiting_steps(tmp_path):
    plan = {"steps": [{"id": "a", "status": "awaiting_learner"}, {"id": "b", "status": "pending"}]}
    raw = {"plan_updates": [{"id": "a", "status": "done", "evidence": "后进先出"},
                            {"id": "a", "status": "done", "evidence": "先进先出"},
                            {"id": "b", "status": "done", "evidence": "后进先出"},
                            {"id": "a", "status": "pending", "evidence": "后进先出"},
                            {"id": "a", "status": "done", "evidence": "   "}]}
    assert validate_analysis(raw, "栈是后进先出", None, [], plan)["plan_updates"] == raw["plan_updates"][:2]
    assert validate_analysis({"plan_updates": [{"id": "a", "status": "done", "evidence": "A B"}]},
                             "A  B", None, [], plan)["plan_updates"] == [
        {"id": "a", "status": "done", "evidence": "A B"}]


def test_analysis_fallback_emits_plan_and_persists_assistant_changes(tmp_path):
    model = FakeChat()
    app = create_app(isolated_settings(tmp_path), chat_model=model)
    with TestClient(app) as client:
        cid = client.post("/api/conversations", json={}).json()["id"]
        plans = PlanStore(app.state.chat_service.store)
        waiting = plans.update(cid, STUDENT, [step("自测", "awaiting_learner"), step("下一步")])["plan"]
        sid = waiting["steps"][0]["id"]
        model.analyses = [{"plan_updates": [{"id": sid, "status": "done", "evidence": ""}]}]
        refused = send(client, cid, "后进先出", "req-analysis-01")
        assert not any(name == "plan" for name, _ in refused)
        model.analyses = [{"plan_updates": [{"id": sid, "status": "done", "evidence": "用户给出了栈的顺序"}]}]
        events = send(client, cid, "栈是后进先出", "req-analysis-02")
        updated = next(data for name, data in events if name == "plan")
        analyzed = next(data for name, data in events if name == "analysis")
        message = analyzed["assistant_message"]
        assert updated["steps"][0]["status"] == "done" and updated["steps"][1]["status"] == "pending"
        assert updated["steps"][0]["completed_message_id"] == message["id"]
        assert message["plan_changes"] == [{"step_id": sid, "title": "自测", "from": "awaiting_learner", "to": "done"}]
        assert model.analysis_calls[-1]["learning_plan"]["steps"][0]["status"] == "awaiting_learner"
        assert client.get(f"/api/conversations/{cid}").json()["messages"][-1]["plan_changes"] == message["plan_changes"]


def used_thread(store, subject_id, request):
    thread = store.create_thread(STUDENT, subject_id, title="讲解", anchor_message_id=None, client_request_id=request)
    store.add_user_message(thread, "开始", f"{request}-start")  # 没写过话的支线会被复用
    return thread


def shared_route(tmp_path):
    """主线计划的第一步交给支线 one，第三步交给支线 two。"""
    ctx, store = ctx_for(tmp_path)
    subject = store.conversation_subject(ctx.conversation_id)
    main = store.subject(subject.id, STUDENT).main_conversation_id
    one, two = (used_thread(store, subject.id, f"shared-thread-{n}") for n in (1, 2))
    ctx.conversation_id = main
    route = call("update_plan", {"steps": [step("A", "in_progress", thread_id=one), step("B"),
                                           step("C", thread_id=two)]}, ctx)["plan"]
    return ctx, store, main, one, two, route


def test_learning_in_a_thread_ticks_the_main_route(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    plans = PlanStore(store)
    a, b, c = (item["id"] for item in route["steps"])
    assert plans.read(one, STUDENT) == plans.read(main, STUDENT)
    context, events = plans.context(one, STUDENT)
    assert "不要再另列计划" in context["from_main"] and "没答也照样勾" in context["from_main"] and events == []
    assert [item.get("here", False) for item in context["steps"]] == [True, False, False]
    assert "from_main" not in plans.context(main, STUDENT)[0]

    pushed = []
    ctx.conversation_id, ctx.on_plan = one, pushed.append
    user = store.add_user_message(one, "懂了，下一步", "shared-user-1")
    ctx.assistant_message_id = store.start_reply(one, user, [])
    # 先列新的一步、再勾上一步，结果也一样；没提到的步骤原样保留
    result = call("update_plan", {"steps": [step("B", "in_progress", id=b), step("A", "done", id=a)]}, ctx)
    assert result["rejected_changes"] == []
    main_plan = plans.read(main, STUDENT)
    assert [(item["title"], item["status"], item["thread_id"]) for item in main_plan["steps"]] == [
        ("A", "done", one), ("B", "in_progress", one), ("C", "pending", two)]
    assert pushed[-1]["conversation_id"] == main and pushed[-1]["version"] == main_plan["version"]
    assert [change["to"] for change in store.message(ctx.assistant_message_id, STUDENT).plan_changes] == ["done", "in_progress"]


def test_a_thread_cannot_rewrite_the_route_or_touch_other_threads(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    a, b, c = (item["id"] for item in route["steps"])
    ctx.conversation_id = one
    result = call("update_plan", {"steps": [
        step("改名", "in_progress", id=a), step("B", "in_progress", id=b), step("C", "done", id=c), step("新的一步"),
    ]}, ctx)
    assert [(item["title"], item["status"]) for item in result["plan"]["steps"]] == [
        ("A", "in_progress"), ("B", "pending"), ("C", "pending")]
    assert len(result["rejected_changes"]) == 3
    call("update_plan", {"steps": [step("A", "done", id=a)]}, ctx)
    again = call("update_plan", {"steps": [step("A", "in_progress", id=a)]}, ctx)
    assert again["plan"]["steps"][0]["status"] == "done"


def test_user_controls_in_a_thread_reach_the_main_route(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    plans = PlanStore(store)
    plans.user_action(one, STUDENT, "patch", route["steps"][1]["id"], status="skipped")
    assert plans.read(main, STUDENT)["steps"][1]["status"] == "skipped"
    assert plans.context(one, STUDENT)[1] == [] and plans.context(main, STUDENT)[1] == ["用户跳过了「B」"]


def test_main_updates_keep_the_link_when_the_model_omits_it(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    updated = call("update_plan", {"steps": [step(item["title"], item["status"], id=item["id"])
                                             for item in route["steps"]]}, ctx)["plan"]
    assert [item["thread_id"] for item in updated["steps"]] == [one, None, two]


def test_an_unlinked_thread_keeps_its_own_plan(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    subject = store.conversation_subject(main)
    alone = used_thread(store, subject.id, "shared-alone")
    ctx.conversation_id = alone
    own = call("update_plan", {"steps": [step("X", "in_progress")]}, ctx)["plan"]
    assert own["conversation_id"] == alone
    assert [item["title"] for item in PlanStore(store).read(main, STUDENT)["steps"]] == ["A", "B", "C"]


def test_continuing_in_a_resolved_thread_does_not_tick_the_step_just_started(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    plans = PlanStore(store)
    store.resolve_thread(one, STUDENT, "讲解", "学完了第一步。", [])
    assert [item["status"] for item in plans.read(main, STUDENT)["steps"]] == ["done", "pending", "pending"]
    ctx.conversation_id = one
    call("update_plan", {"steps": [step("B", "in_progress", id=route["steps"][1]["id"])]}, ctx)
    assert [item["status"] for item in plans.read(main, STUDENT)["steps"]] == ["done", "in_progress", "pending"]


def test_a_step_the_user_skipped_stays_skipped(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    plans = PlanStore(store)
    a, b, c = (item["id"] for item in route["steps"])
    plans.user_action(main, STUDENT, "patch", b, status="skipped")
    plans.user_action(main, STUDENT, "patch", c, status="skipped")
    ctx.conversation_id = one
    call("update_plan", {"steps": [step("A", "in_progress", id=a), step("B", "skipped", id=b), step("C", "skipped", id=c)]}, ctx)
    assert plans.read(main, STUDENT)["steps"][1]["thread_id"] is None
    for thread in (one, two):
        store.resolve_thread(thread, STUDENT, "讲解", "学完了。", [])
    assert [item["status"] for item in plans.read(main, STUDENT)["steps"]] == ["done", "skipped", "skipped"]


def test_a_correct_quiz_in_a_thread_can_tick_only_its_own_current_step(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    plans = PlanStore(store)
    a, b, c = (item["id"] for item in route["steps"])
    with store.connection() as db:
        assert plans.quiz_step_ids(db, one) == {a}
        assert plans.quiz_step_ids(db, two) == plans.quiz_step_ids(db, main) == set()
        assert plans.complete_awaiting_step(db, one, STUDENT, c) is None
        assert plans.complete_awaiting_step(db, one, STUDENT, a) == {"id": a, "title": "A"}
    assert [item["status"] for item in plans.read(main, STUDENT)["steps"]] == ["done", "pending", "pending"]


def test_the_after_reply_check_in_a_thread_reads_the_shared_route(tmp_path):
    ctx, store, main, one, two, route = shared_route(tmp_path)
    plan, changes = PlanStore(store).apply_analysis(one, STUDENT, [], None, None)
    assert plan["conversation_id"] == main and changes == []
