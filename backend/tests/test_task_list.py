"""The live step list of one reply: validation, streaming, storage and who is offered it."""

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from app.agent_tools import task_list
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, parse, send
from tests.test_research_mode import (
    Fetcher, Model, SearchClient, claim, conversation, output, setup, start, url,
)


def steps(*statuses):
    return [{"title": f"第 {index} 件事", "status": status} for index, status in enumerate(statuses, 1)]


def statuses(value):
    return [step["status"] for step in value["steps"]]


class Working(FakeChat):
    """Replies with the scripted task_list calls one round at a time, then with text."""

    def __init__(self, *rounds, fail=False):
        super().__init__()
        self.rounds, self.fail, self.offered, self.outputs = list(rounds), fail, [], []

    async def stream(self, messages, tools=None):
        self.calls.append(messages)
        self.offered.append({tool["function"]["name"] for tool in tools or []})
        done = sum(message["role"] == "tool" for message in messages)
        if done:
            self.outputs.append(messages[-1]["content"])
        if done < len(self.rounds):
            yield "tool_calls", [{"id": f"t{done}", "name": "task_list",
                                  "arguments": json.dumps(self.rounds[done], ensure_ascii=False)}]
            yield "finish", "tool_calls"
            return
        yield "text", "都做好了。"
        if self.fail:
            from app.agents.llm import ProviderError
            raise ProviderError(502, "模型断开了。")
        yield "finish", "stop"


def test_update_keeps_the_intro_and_one_active_step():
    first = task_list.update({"intro": " 我先查资料，\n再整理。", "steps": steps("in_progress", "in_progress", "pending")}, None)
    assert first["intro"] == "我先查资料， 再整理。"
    assert statuses(first) == ["in_progress", "pending", "pending"]
    second = task_list.update({"steps": steps("completed", "in_progress")}, first)
    assert second["intro"] == first["intro"] and statuses(second) == ["completed", "in_progress"]
    assert statuses(task_list.finished(second)) == ["completed", "completed"]
    assert statuses(task_list.finished(first)) == ["completed", "pending", "pending"], "没开始的不能算做完"


@pytest.mark.parametrize("value", [
    None, [], steps("pending"), steps(*["pending"] * 9), [{"title": " ", "status": "pending"}] * 2, steps("done", "pending"), ["a", "b"],
])
def test_invalid_lists_are_rejected(value):
    with pytest.raises(ValueError):
        task_list.update({"steps": value}, None)


def test_list_is_streamed_stored_and_closed_when_the_reply_completes(tmp_path):
    model = Working(
        {"intro": "我先查资料，再整理成提纲。", "steps": steps("in_progress", "pending")},
        {"steps": steps("bad", "pending")},
        {"steps": steps("completed", "in_progress")},
    )
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        cid = client.post("/api/conversations", json={"client_request_id": "tasks-conv-01"}).json()["id"]
        response = client.post(f"/api/conversations/{cid}/messages", json={"content": "整理一下", "client_request_id": "tasks-0001"})
        events = parse(response.text)
        streamed = [data for kind, data in events if kind == "tasks"]
        assert [statuses(item) for item in streamed] == [["in_progress", "pending"], ["completed", "in_progress"]]
        assert "status" in model.outputs[1], "写错时把原因告诉模型"
        done = next(data for kind, data in events if kind == "done")["message"]
        assert done["task_list"]["intro"] == "我先查资料，再整理成提纲。"
        assert statuses(done["task_list"]) == ["completed", "completed"]
        assert client.get(f"/api/conversations/{cid}").json()["messages"][-1]["task_list"] == done["task_list"]
        # 下一轮不带着上一轮的清单
        model.rounds = []
        send(client, cid, "谢谢", "tasks-0002")
        assert client.get(f"/api/conversations/{cid}").json()["messages"][-1]["task_list"] is None


def test_a_failed_reply_keeps_the_step_it_stopped_at(tmp_path):
    model = Working({"steps": steps("completed", "in_progress", "pending")}, fail=True)
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        cid = client.post("/api/conversations", json={"client_request_id": "tasks-conv-02"}).json()["id"]
        send(client, cid, "整理一下", "tasks-0003")
        message = client.get(f"/api/conversations/{cid}").json()["messages"][-1]
        assert message["status"] == "failed"
        assert statuses(message["task_list"]) == ["completed", "in_progress", "pending"]


def test_offered_in_chats_spaces_and_modes_but_not_to_the_assistant(tmp_path):
    model = Working()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        chat = client.post("/api/conversations", json={"client_request_id": "tasks-conv-03"}).json()["id"]
        subject = client.post("/api/subjects", json={"name": "操作系统"}).json()
        thread = client.post(f"/api/subjects/{subject['id']}/threads",
                             json={"title": "练习", "client_request_id": "tasks-conv-04"}).json()["id"]
        for index, (cid, mode) in enumerate([
            (chat, None), (chat, "organize"), (subject["main_conversation_id"], None), (thread, None), (thread, "explain"),
        ]):
            client.post(f"/api/conversations/{cid}/messages",
                        json={"content": "帮我整理", "client_request_id": f"tasks-offer-{index}", "mode": mode})
            assert "task_list" in model.offered[-1], (index, mode)
            assert "拿不准就不列" in model.calls[-1][0]["content"]
        assistant = client.get("/api/assistant").json()["id"]
        send(client, assistant, "我最近学得怎么样", "tasks-offer-9")
        assert "task_list" not in model.offered[-1]


def test_regenerating_starts_without_the_old_list(tmp_path):
    model = Working({"steps": steps("completed", "in_progress", "pending")}, fail=True)
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        cid = client.post("/api/conversations", json={"client_request_id": "tasks-conv-05"}).json()["id"]
        send(client, cid, "整理一下", "tasks-0005")
        model.rounds, model.fail = [], False
        client.post(f"/api/conversations/{cid}/regenerate")
        message = client.get(f"/api/conversations/{cid}").json()["messages"][-1]
        assert message["status"] == "complete" and message["task_list"] is None


def test_research_progress_is_the_reply_list_and_not_a_plan_change(tmp_path):
    async def scenario():
        events, link = [], url(0)
        model = Model(events, extract=lambda body: [claim("默认值为零。")], draft="已核对 [网页1]。")
        store, service, _, _ = setup(tmp_path, model)
        service.web_search_client = SearchClient(events, [link])
        service.web_fetcher = Fetcher(events, {link: "默认值为零。"})
        try:
            generation = start(store, service, conversation(store))
            await generation.task
            message, sse = output(store, generation)
            assert message.status == "complete"
            lists = [data for kind, data in sse if kind == "tasks"]
            assert len(lists) > 1 and "in_progress" in statuses(lists[0]) + statuses(lists[1])
            assert message.task_list["intro"] and "in_progress" not in statuses(message.task_list)
            assert not message.plan_changes, "否则同一条回复里会显示两遍"
        finally:
            await service.close()
    asyncio.run(scenario())
