from fastapi.testclient import TestClient

from app.chat.agent import learning_context
from app.chat.next_actions import choose
from app.chat.plan import PlanStore
from app.main import create_app
from app.models.schemas import DEMO_STUDENT
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, send
from tests.test_learning_overview import add_memory

LONG = "栈像一摞盘子，后放上去的先拿走，这就是后进先出。" * 4


def test_next_action_enum_stays_inside_two_and_skips_uncertain_cases():
    practice = {"steps": [{"title": "做一道练习", "status": "pending", "note": ""}], "completed_at": None}
    explain = {"steps": [{"title": "讲解定义", "status": "pending", "note": ""}], "completed_at": None}
    waiting = {"steps": [{"title": "说说栈", "status": "awaiting_learner", "note": ""}], "completed_at": None}
    done = {"steps": [{"title": "做一道练习", "status": "done", "note": ""}], "completed_at": "t"}
    assert choose(reply=LONG, started=practice, after=practice) == ["quiz"]
    assert choose(reply=LONG, started=explain, after=waiting) == ["quiz"]
    assert choose(reply="好的。", started=practice, after=practice) == []
    assert choose(reply=LONG, started=explain, after=explain) == []
    assert choose(reply=LONG, started=practice, after=done) == ["schedule", "save_note"]
    assert choose(reply=LONG, started=done, after=done) == []
    assert choose(reply=LONG, started=None, after=done) == []


def test_next_actions_come_from_the_live_turn_and_mistakes_add_no_button(tmp_path):
    model = FakeChat(replies=[LONG, "好。", "好。"], analyses=[
        {},
        {"observations": [{"kind": "misconception", "topic": "栈的顺序", "summary": "记成先进先出",
                           "evidence": "先进先出", "reason": "原话", "effect": "reinforces"}]},
        {"observations": [{"kind": "misconception", "topic": "栈的顺序", "summary": "还是记反",
                           "evidence": "还是先进先出", "reason": "原话", "effect": "reinforces"}]},
    ])
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        # 「考考我」是学习空间的下一步；反复说错只记进学情，不弹按钮
        space = client.post("/api/subjects", json={"name": "栈"}).json()
        conversation = {"id": space["main_conversation_id"]}
        PlanStore(client.app.state.chat_service.store).update(conversation["id"], DEMO_STUDENT, [
            {"title": "做一道练习", "status": "pending", "note": ""},
        ])
        send(client, conversation["id"], "讲一下栈", "req-00000001")
        send(client, conversation["id"], "我认为栈是先进先出", "req-00000002")
        send(client, conversation["id"], "我还是先进先出", "req-00000003")
        assistants = [item for item in client.get(f"/api/conversations/{conversation['id']}").json()["messages"]
                      if item["role"] == "assistant"]
    assert assistants[0]["next_actions"] == ["quiz"]
    assert assistants[1]["next_actions"] == []
    assert assistants[2]["next_actions"] == []


def test_preference_waits_for_a_yes_and_a_no_is_not_asked_again(tmp_path):
    analyses = [
        {"profile_ops": [{"layer": "Preference", "content": "喜欢先看例子"},
                         {"layer": "Identity", "content": "计算机专业"}]},
        {"profile_ops": [{"layer": "Preference", "content": "喜欢先看例子"}]},
        {"profile_ops": [{"layer": "Preference", "content": "喜欢先看推导"}]},
    ]
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=FakeChat(analyses=analyses))) as client:
        first = client.post("/api/conversations", json={}).json()
        send(client, first["id"], "我喜欢先看例子", "req-00000001")
        notes = client.get("/api/agent-memory").json()["user"]
        assert "[关于我] 计算机专业" in notes and "喜欢先看例子" not in notes
        prompt = next(item["preference_prompt"] for item in client.get(f"/api/conversations/{first['id']}").json()["messages"]
                      if item.get("preference_prompt"))
        assert prompt["text"] == "看起来你喜欢先看例子，要记住吗？"
        assert len(prompt["text"]) <= 20
        assert client.post(f"/api/preferences/{prompt['id']}", json={"allow": False}).json()["status"] == "declined"
        assert "喜欢先看例子" not in client.get("/api/agent-memory").json()["user"]
        assert client.post(f"/api/preferences/{prompt['id']}", json={"allow": True}).status_code == 404
        second = client.post("/api/conversations", json={}).json()
        send(client, second["id"], "还是喜欢先看例子", "req-00000002")
        assert not any(item.get("preference_prompt") for item in client.get(f"/api/conversations/{second['id']}").json()["messages"])
        third = client.post("/api/conversations", json={}).json()
        send(client, third["id"], "我喜欢先看推导", "req-00000003")
        kept = next(item["preference_prompt"] for item in client.get(f"/api/conversations/{third['id']}").json()["messages"]
                    if item.get("preference_prompt"))
        assert client.post(f"/api/preferences/{kept['id']}", json={"allow": True}).json()["status"] == "accepted"
        assert "[学习偏好] 喜欢先看推导" in client.get("/api/agent-memory").json()["user"]
        assert not any(item.get("preference_prompt") for item in client.get(f"/api/conversations/{third['id']}").json()["messages"])


def test_only_the_space_main_thread_carries_the_whole_space_status(tmp_path):
    model = FakeChat()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        store = client.app.state.chat_service.store
        space = client.post("/api/subjects", json={"name": "数据结构"}).json()
        other = client.post("/api/subjects", json={"name": "电路"}).json()
        for index in range(9):
            add_memory(store, DEMO_STUDENT, space["id"], f"误区{index}", mem_id=f"gap-{index}", status="suspected")
        add_memory(store, DEMO_STUDENT, space["id"], "递归边界", mem_id="gap-again", status="needs_review")
        add_memory(store, DEMO_STUDENT, space["id"], "已解决的", mem_id="solved", status="resolved")
        add_memory(store, DEMO_STUDENT, space["id"], "入栈", mem_id="known", kind="mastery", status="observed")
        add_memory(store, DEMO_STUDENT, other["id"], "别的空间", mem_id="elsewhere", status="needs_review")

        # 和任何一条误区都不沾边的一句话，主线也知道整个空间的情况
        send(client, space["main_conversation_id"], "今天先学哪里", "req-00000001")
        status = learning_context(model.calls[-1])["space_gaps"]
        assert status["open_misconceptions"][0]["topic"] == "递归边界"
        assert len(status["open_misconceptions"]) == 8 and status["not_shown"] == 2
        assert status["mastered_count"] == 2
        assert not {"已解决的", "别的空间"} & {item["topic"] for item in status["open_misconceptions"]}

        # 解决后下一轮就不再出现
        client.patch("/api/learner-memories/gap-again", json={"status": "resolved"}).raise_for_status()
        send(client, space["main_conversation_id"], "继续", "req-00000002")
        status = learning_context(model.calls[-1])["space_gaps"]
        assert status["mastered_count"] == 3 and status["not_shown"] == 1
        assert "递归边界" not in {item["topic"] for item in status["open_misconceptions"]}

        thread = client.post(f"/api/subjects/{space['id']}/threads",
                             json={"title": "栈", "client_request_id": "gap-thread"}).json()
        free = client.post("/api/conversations", json={}).json()
        for number, conversation in enumerate((thread, free), start=3):
            send(client, conversation["id"], "讲讲别的", f"req-0000000{number}")
            assert "space_gaps" not in learning_context(model.calls[-1])
