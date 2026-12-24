"""建议回复不能替学习者作答：等待作答时短路不调模型，意愿/陈述场景仍可调模型。"""

import json

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.chat.plan import PlanStore
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_agent_regressions import STUDENT
from tests.test_chat import FakeChat, send


def _setup_app(tmp_path, monkeypatch, reply_text, *, llm_response="好，我们先按你的节奏继续看下一步。"):
    calls = []

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def post(self, url, json, headers):
            calls.append(json)
            return httpx.Response(200, json={"choices": [{"message": {"content": llm_response}}]})

    monkeypatch.setattr(httpx, "AsyncClient", FakeClient)
    monkeypatch.setattr("app.agents.llm.provider_endpoint", lambda cfg: ("https://x", "k"))
    settings = isolated_settings(tmp_path).model_copy(update={
        "llm_api_key": SecretStr("k"),
        "llm_base_url": "https://llm.test/v1",
        "llm_model": "suggest-m",
    })
    app = create_app(settings, chat_model=FakeChat([reply_text]))
    return app, calls


@pytest.mark.parametrize(
    "reply_text",
    [
        "队列判满时 front 和 rear 是什么关系？",
        "队列判满时 front 和 rear 是什么关系？想一想再告诉我，不确定也没关系。",
        "队列判满时 front 和 rear 是什么关系？\n\n想一想再告诉我，不确定也没关系。",
        "举个例子，例如数组长度为 5、front=0、rear=4 时，再入队会发生什么？",
        "队列判满时是 front == rear 还是 (rear + 1) % n == front？",
        "队列判满时 front 和 rear 是什么关系？或者要不要我先给点提示？",
        "为什么这里要牺牲一个存储单元？你可以画个 4 格数组看看。",
        "队列判满时 front 和 rear 是什么关系？」",
        "循环队列判满时，要不要牺牲一个存储单元？",
        "在单链表头插法中，要不要先保存原来的 head 指针？",
        "析构函数是否需要声明为虚函数？",
        "你觉得判满时哪个条件成立？\n\n- A. front == rear\n- B. (rear + 1) % n == front\n- C. rear == n - 1\n- D. 都不对",
        "队列判满时 front 和 rear 是什么关系？\n\n如果一时想不起来，可以回看讲义第 5 页的循环队列图，那里有线索。",
    ],
)
def test_suggest_reply_skips_model_when_awaiting_answer(tmp_path, monkeypatch, reply_text):
    app, calls = _setup_app(tmp_path, monkeypatch, reply_text, llm_response="(rear + 1) % n == front。")
    with TestClient(app) as client:
        conversation = client.post("/api/conversations", json={}).json()
        send(client, conversation["id"], "循环队列怎么判满", "req-await")
        body = client.get(f"/api/conversations/{conversation['id']}/suggest-reply").json()
    assert calls == []
    assert 12 <= len(body["suggestion"]) <= 80
    assert "rear" not in body["suggestion"] and "front" not in body["suggestion"]
    assert body["message_id"]


def test_suggest_reply_follows_english_conversation(tmp_path, monkeypatch):
    app, calls = _setup_app(tmp_path, monkeypatch, "What is the relation between front and rear when the queue is full?")
    with TestClient(app) as client:
        conversation = client.post("/api/conversations", json={}).json()
        send(client, conversation["id"], "How do I tell a circular queue is full", "req-english")
        body = client.get(f"/api/conversations/{conversation['id']}/suggest-reply").json()
    assert calls == []
    assert body["suggestion"].isascii()
    assert "hint" in body["suggestion"]


def test_suggest_reply_skips_model_for_micro_quiz_widget(tmp_path, monkeypatch):
    quiz = {
        "type": "micro_quiz",
        "topic": "循环队列",
        "question": "判满条件是什么？",
        "options": ["front == rear", "(rear + 1) % n == front"],
        "answerIndex": 1,
        "explanation": "保留一个空位。",
    }
    reply_text = "来看看下面这道小题。\n```knowgap-widget\n" + json.dumps(quiz, ensure_ascii=False) + "\n```"
    app, calls = _setup_app(tmp_path, monkeypatch, reply_text, llm_response="我选第二个选项。")
    with TestClient(app) as client:
        conversation = client.post("/api/conversations", json={}).json()
        send(client, conversation["id"], "考考我", "req-quiz")
        body = client.get(f"/api/conversations/{conversation['id']}/suggest-reply").json()
    assert calls == []
    assert "已完成" not in body["suggestion"]
    assert "第二个" not in body["suggestion"]
    assert 12 <= len(body["suggestion"]) <= 80


def test_suggest_reply_skips_model_for_awaiting_learner_plan_step(tmp_path, monkeypatch):
    app, calls = _setup_app(tmp_path, monkeypatch, "这部分规则我已经列在上面了。", llm_response="直接告诉我答案吧。")
    with TestClient(app) as client:
        conversation = client.post("/api/conversations", json={}).json()
        send(client, conversation["id"], "讲讲判满", "req-plan")
        PlanStore(client.app.state.chat_service.store).update(
            conversation["id"],
            STUDENT,
            [{"id": "step-1", "title": "自己写出判满公式", "status": "awaiting_learner", "note": "等待推导"}],
        )
        body = client.get(f"/api/conversations/{conversation['id']}/suggest-reply").json()
    assert calls == []
    assert 12 <= len(body["suggestion"]) <= 80


def test_suggest_reply_calls_model_for_willingness_and_statement(tmp_path, monkeypatch):
    for idx, reply_text in enumerate([
        "讲完队列的基本概念了，要不要继续？",
        "这部分讲完了，要不要我出一道题？",
        "先到这里，要不要休息一下？",
        "接下来先看判满条件还是先看判空条件？",
        "这块内容讲完了，需要我出题吗？",
        "栈是一种后进先出的数据结构。",
        "```python\n# 这里会越界吗？\nx = a if cond else b\n```\n这段代码会安全处理边界情况。",
        "三元表达式写成 `cond ? a : b`，表示条件成立取 a。",
        "为什么栈是后进先出？因为最后压入的元素最先弹出。",
    ]):
        app, calls = _setup_app(tmp_path / str(idx), monkeypatch, reply_text)
        with TestClient(app) as client:
            conversation = client.post("/api/conversations", json={}).json()
            send(client, conversation["id"], "继续", f"req-ok-{idx}")
            body = client.get(f"/api/conversations/{conversation['id']}/suggest-reply").json()
        assert len(calls) == 1, f"expected model call for: {reply_text}"
        prompt_text = calls[0]["messages"][0]["content"]
        assert "不得给出 assistant 所提问题的答案、结论或推导" in prompt_text
        assert body["suggestion"] == "好，我们先按你的节奏继续看下一步。"


@pytest.mark.parametrize("path", ["/api/assistant", "/api/onboarding/start"])
def test_suggest_reply_stays_quiet_in_assistant_and_first_interview(tmp_path, monkeypatch, path):
    """助理和首次访谈问的是学习者自己的情况：不替他们猜，也不给答题用的提示。"""
    app, calls = _setup_app(tmp_path, monkeypatch, "你这周想先学哪一科？")
    with TestClient(app) as client:
        opened = client.get(path) if path.endswith("assistant") else client.post(path, json={})
        conversation_id = opened.json().get("conversation_id") or opened.json()["id"]
        if path.endswith("assistant"):
            send(client, conversation_id, "你好", "req-quiet")
        body = client.get(f"/api/conversations/{conversation_id}/suggest-reply").json()
    assert calls == []
    assert body == {"suggestion": "", "message_id": None}
