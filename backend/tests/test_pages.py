"""页面：生成、局部修改、退回、归属、重新生成时撤回、删除后的去处和导出。"""

import asyncio
import io
import json
from types import SimpleNamespace

import httpx
import pytest
from docx import Document
from pydantic import SecretStr

from app.agent_tools import pages as page_tools
from app.agent_tools.guard import ToolError
from app.agents.llm import ChatCompletionsChat
from app.chat.pages import PageError, edit_markdown, excerpt
from app.models.schemas import DEMO_STUDENT
from tests.test_assistant import ToolCaptureChat, _close_client, _make_app, _send_assistant
from tests.test_chat import isolated_settings, parse

OUTLINE = """> 先背第一部分，主观题占 80 分。

## 先背

- 实践对认识的决定作用
- 矛盾的同一性与斗争性

## 再背

各章常见的简答题。

### 细目

- 价值规律

## 公式

剩余价值率 $m'=m/v$
"""


def call(name, **arguments):
    return {"id": f"call-{abs(hash(json.dumps(arguments, ensure_ascii=False)))}", "name": name,
            "arguments": json.dumps(arguments, ensure_ascii=False)}


def turn(*calls):
    return {"tool_calls": list(calls), "finish": "tool_calls"}


def turn_context(model, index):
    """第 index 次调用时，模型看到的那段 turn_context。"""
    messages = model.calls[index]
    return next(str(message["content"]) for message in reversed(messages) if "latest_user_message" in str(message["content"]))


@pytest.fixture
def app(tmp_path):
    made = []

    def make(*steps):
        model = ToolCaptureChat(steps=list(steps))
        _, client, _, _, service = _make_app(tmp_path, model)
        made.append(client)
        return SimpleNamespace(model=model, client=client, service=service, pages=service.pages,
                               assistant=client.get("/api/assistant").json()["id"])
    yield make
    for client in made:
        _close_client(client)


def new_chat(client, request="chat-request-0001", subject_id=None):
    return client.post("/api/conversations", json={"client_request_id": request, "subject_id": subject_id}).json()["id"]


def say(client, conversation_id, text, request, **extra):
    response = client.post(f"/api/conversations/{conversation_id}/messages",
                           json={"content": text, "client_request_id": request, **extra})
    assert response.status_code == 200, response.text
    return parse(response.text)


# ------------------------------------------------------------------ 局部修改

def test_section_rewrite_keeps_the_heading_and_the_sections_after_it():
    text, log = edit_markdown(OUTLINE, [{"op": "section", "heading": "再背", "markdown": "## 再背\n\n- 商品的二因素"}])
    assert text.count("## 再背") == 1 and "- 商品的二因素" in text
    assert "价值规律" not in text, "下级小标题属于这一节"
    assert "实践对认识" in text and "剩余价值率" in text and "\n\n## 公式" in text
    assert log == ["重写「再背」这一节"]


def test_inserting_into_a_list_keeps_it_one_list_and_other_blocks_get_a_blank_line():
    text, _ = edit_markdown(OUTLINE, [
        {"op": "insert_after", "after": "实践对认识的决定作用", "markdown": "- 认识的反作用"},
        {"op": "insert_after", "after": "各章常见的简答题。", "markdown": "时间够再背。"},
        {"op": "delete", "find": "- 矛盾的同一性与斗争性"},
        {"op": "append", "markdown": "## 考前\n\n合上默写。"},
    ])
    assert "- 实践对认识的决定作用\n- 认识的反作用\n\n## 再背" in text
    assert "各章常见的简答题。\n\n时间够再背。\n\n### 细目" in text
    assert text.endswith("$m'=m/v$\n\n## 考前\n\n合上默写。")


@pytest.mark.parametrize("operation, reason", [
    ({"op": "replace", "find": "没有这句", "replace": "x"}, "没有找到"),
    ({"op": "delete", "find": "背"}, "出现了"),
    ({"op": "section", "heading": "第九部分", "markdown": "x"}, "现有的小标题：先背、再背、细目、公式"),
    ({"op": "append", "markdown": " "}, "是空的"),
    ({"op": "shuffle"}, "不支持"),
])
def test_a_change_that_does_not_fit_changes_nothing(operation, reason):
    with pytest.raises(PageError, match="第 2 项没有执行，整批都没有改") as failure:
        edit_markdown(OUTLINE, [{"op": "append", "markdown": "新内容"}, operation])
    assert reason in str(failure.value)


def test_hash_lines_inside_code_are_not_headings():
    text = "## 代码\n\n```python\n# 先背\nx = 1\n```\n\n## 先背\n\n旧"
    assert edit_markdown(text, [{"op": "section", "heading": "先背", "markdown": "新"}])[0].endswith("```\n\n## 先背\n\n新")


# ------------------------------------------------------------------ 从对话里生成和修改

def test_assistant_writes_a_page_then_edits_the_one_the_learner_is_reading(app):
    run = app(turn(call("create_page", title="马原背诵提纲", content="# 马原背诵提纲\n\n" + OUTLINE)), {"text": "写好了，先背第一部分。"})
    events = _send_assistant(run.client, run.assistant, "把马原要背的整理成提纲", "page-req-0001")
    card = next(data for name, data in events if name == "page")
    assert card["action"] == "created" and card["title"] == "马原背诵提纲" and card["excerpt"].startswith("> 先背第一部分")
    message = next(data["message"] for name, data in events if name == "done")
    assert [item["id"] for item in message["pages"]] == [card["id"]]
    page = run.client.get(f"/api/pages/{card['id']}").json()
    assert not page["content"].startswith("# "), "标题不重复写进正文"

    run.model.steps = [turn(call("edit_page", page_id=card["id"], operations=[
        {"op": "section", "heading": "再背", "markdown": "- 展开后的简答题"}])), {"text": "第二部分展开了。"}]
    before = len(run.model.calls)
    events = say(run.client, run.assistant, "第二部分展开点", "page-req-0002", page_id=card["id"])
    context = turn_context(run.model, before)
    assert "open_page" in context and "各章常见的简答题" in context and "不用交给支线" not in context
    edited = next(data for name, data in events if name == "page")
    assert edited["action"] == "edited" and edited["changes"] == 1
    page = run.client.get(f"/api/pages/{card['id']}").json()
    assert page["seq"] == 2 and "展开后的简答题" in page["content"]
    assert [item["note"] for item in page["versions"]] == ["重写「再背」这一节", ""]


def test_queued_message_keeps_the_page_it_was_said_on(app):
    run = app({"text": "好。"})
    page = run.pages.create(DEMO_STUDENT, "计划", "周一背单词", conversation_id=run.assistant)
    response = run.client.post(f"/api/conversations/{run.assistant}/outbox", json={
        "content": "改到周二", "client_request_id": "queued-req-0001", "page_id": page["id"]})
    assert response.status_code == 200
    for _ in range(200):
        if run.model.calls:
            break
        run.client.get("/health")
    assert "周一背单词" in turn_context(run.model, 0)


def test_later_turns_only_hear_the_titles_and_can_read_the_rest(app):
    run = app({"text": "好。"})
    page = run.pages.create(DEMO_STUDENT, "计划", "周一背单词", conversation_id=run.assistant)
    _send_assistant(run.client, run.assistant, "你好", "page-req-0003")
    context = turn_context(run.model, 0)
    assert page["id"] in context and "周一背单词" not in context and "pages_hint" in context


# ------------------------------------------------------------------ 归属

def ctx_for(run, conversation_id, subject_id=None, open_page_id=None):
    return SimpleNamespace(pages=run.pages, student_id=DEMO_STUDENT, conversation_id=conversation_id, subject_id=subject_id,
                           open_page_id=open_page_id, assistant_message_id=None, on_page=lambda page: None)


def test_pages_stay_inside_their_space_unless_the_learner_opened_them(app):
    run = app()
    space = run.client.post("/api/subjects", json={"name": "计组"}).json()
    page = run.pages.create(DEMO_STUDENT, "流水线", "内容", conversation_id=space["main_conversation_id"], subject_id=space["id"])
    chat = new_chat(run.client)
    with pytest.raises(ToolError, match="找不到这一页"):
        page_tools.run("read_page", {"page_id": page["id"]}, ctx_for(run, chat))
    assert "内容" in page_tools.run("read_page", {"page_id": page["id"]}, ctx_for(run, chat, open_page_id=page["id"]))
    assert "内容" in page_tools.run("read_page", {"page_id": page["id"]}, ctx_for(run, "other-thread", subject_id=space["id"]))
    assert run.pages.nearby(DEMO_STUDENT, chat, None) == []
    assert run.pages.get(page["id"], "someone-else") is None


def test_long_pages_are_read_in_parts(app):
    run = app()
    page = run.pages.create(DEMO_STUDENT, "长", "\n".join(f"第 {i} 行" + "字" * 100 for i in range(1, 201)), conversation_id=run.assistant)
    ctx, seen, start = ctx_for(run, run.assistant), "", 1
    while True:
        text = page_tools.run("read_page", {"page_id": page["id"], "start_line": start}, ctx)
        assert len(text) < 8000
        seen += text
        if "没读完" not in text:
            break
        start = int(text.split("start_line=")[1].split("。")[0])
    assert all(f"第 {i} 行字" in seen for i in range(1, 201))


# ------------------------------------------------------------------ 退回和重新生成

def test_stepping_back_twice_and_editing_from_there(app):
    run = app()
    page_id = run.pages.create(DEMO_STUDENT, "计划", "一")["id"]
    for text in ("二", "三"):
        run.pages.save(page_id, DEMO_STUDENT, text)
    url = f"/api/pages/{page_id}"
    for seq, content in ((2, "二"), (1, "一"), (3, "三"), (1, "一")):
        assert run.client.post(f"{url}/version", json={"seq": seq}).json()["content"] == content
    assert run.client.get(url, params={"seq": 3}).json()["content"] == "三", "没再改之前，后面的版本还能看"
    assert run.pages.save(page_id, DEMO_STUDENT, "四")["seq"] == 2
    assert [item["seq"] for item in run.client.get(url).json()["versions"]] == [2, 1]
    assert run.client.post(f"{url}/version", json={"seq": 3}).status_code == 404


def test_edit_refuses_when_the_learner_switched_versions_meanwhile(app):
    run = app()
    page_id = run.pages.create(DEMO_STUDENT, "计划", "一")["id"]
    run.pages.save(page_id, DEMO_STUDENT, "二")
    with pytest.raises(PageError, match="换到了另一版"):
        run.pages.save(page_id, DEMO_STUDENT, "三", base_seq=1)


def test_regenerating_replaces_the_page_instead_of_leaving_a_second_one(app):
    run = app(turn(call("create_page", title="提纲", content="第一次写的")), {"text": "好了。"},
              turn(call("create_page", title="提纲", content="第二次写的")), {"text": "好了。"})
    _send_assistant(run.client, run.assistant, "整理成提纲", "page-req-0004")
    assert run.client.post(f"/api/conversations/{run.assistant}/regenerate").status_code == 200
    pages = run.client.get("/api/pages").json()
    assert [page["excerpt"] for page in pages] == ["第二次写的"]


def test_regenerating_an_edit_starts_from_the_page_before_it(app):
    run = app()
    page_id = run.pages.create(DEMO_STUDENT, "提纲", "原文", conversation_id=run.assistant)["id"]
    run.model.steps = [turn(call("edit_page", page_id=page_id, operations=[{"op": "append", "markdown": "补一句"}])), {"text": "补好了。"}] * 2
    _send_assistant(run.client, run.assistant, "补一句", "page-req-0005")
    assert run.client.post(f"/api/conversations/{run.assistant}/regenerate").status_code == 200
    page = run.client.get(f"/api/pages/{page_id}").json()
    assert page["content"].count("补一句") == 1 and page["seq"] == 2


# ------------------------------------------------------------------ 资料里的页面

def test_page_outlives_its_conversation_and_gets_a_new_one_when_talked_to(app):
    run = app()
    chat = new_chat(run.client)
    page_id = run.pages.create(DEMO_STUDENT, "提纲", "内容", conversation_id=chat)["id"]
    assert run.client.post(f"/api/pages/{page_id}/conversation").json() == {"conversation_id": chat}
    assert run.client.delete(f"/api/conversations/{chat}").status_code == 204
    assert run.client.get(f"/api/pages/{page_id}").json()["conversation_id"] is None
    fresh = run.client.post(f"/api/pages/{page_id}/conversation").json()["conversation_id"]
    assert fresh != chat and run.client.get(f"/api/conversations/{fresh}").json()["title"] == "提纲"
    assert run.client.post(f"/api/pages/{page_id}/conversation").json()["conversation_id"] == fresh


@pytest.mark.parametrize("materials, left", [("general", 1), ("delete", 0)])
def test_deleting_a_space_treats_pages_like_its_materials(app, materials, left):
    run = app()
    space = run.client.post("/api/subjects", json={"name": "计组"}).json()
    run.pages.create(DEMO_STUDENT, "流水线", "内容", conversation_id=space["main_conversation_id"], subject_id=space["id"])
    run.client.delete(f"/api/subjects/{space['id']}", params={"materials": materials})
    pages = run.client.get("/api/pages").json()
    assert len(pages) == left and all(page["subject_id"] is None for page in pages)


def test_rename_survives_stepping_back_and_delete_is_final(app):
    run = app()
    page_id = run.pages.create(DEMO_STUDENT, "旧名", "一")["id"]
    run.pages.save(page_id, DEMO_STUDENT, "二")
    url = f"/api/pages/{page_id}"
    assert run.client.patch(url, json={"title": " 新名 "}).json()["title"] == "新名"
    assert run.client.post(f"{url}/version", json={"seq": 1}).json()["title"] == "新名"
    assert run.client.patch(url, json={"title": "  "}).status_code == 422
    assert run.client.delete(url).status_code == 204
    assert run.client.get(url).status_code == run.client.delete(url).status_code == 404


def test_export_leaves_out_interactive_figures(app):
    run = app()
    figure = "```knowgap-visual\n<div>图</div>\n```"
    page_id = run.pages.create(DEMO_STUDENT, "提纲", f"{OUTLINE}\n{figure}\n\n| 项 | 数 |\n| --- | --- |\n| 甲 | 1 |")["id"]
    response = run.client.get(f"/api/pages/{page_id}/export/docx")
    document = Document(io.BytesIO(response.content))
    text = "\n".join(paragraph.text for paragraph in document.paragraphs)
    assert "提纲" in text and "价值规律" in text and "<div>" not in text and "交互图示" in text
    assert document.tables[0].cell(1, 0).text == "甲"
    assert run.client.get(f"/api/pages/{page_id}/export/md").text.startswith("# 提纲\n\n> 先背")
    assert "<div>" not in excerpt(f"{figure}\n正文")


# ------------------------------------------------------------------ 写的时候让人知道在写

def test_the_learner_hears_that_a_page_is_being_written_before_it_is_finished(app):
    class SlowWriter(ToolCaptureChat):
        async def stream(self, messages, tools=None):
            if not self.calls:
                yield "tool_name", "create_page"
                yield "tool_name", "memory"
            async for item in super().stream(messages, tools):
                yield item

    run = app()
    run.model.__class__ = SlowWriter
    run.model.steps = [turn(call("create_page", title="提纲", content="内容")), {"text": "好了。"}]
    names = [(name, data.get("name")) for name, data in _send_assistant(run.client, run.assistant, "整理成提纲", "page-req-0006")
             if name in {"tool_writing", "tool_start", "page"}]
    assert names == [("tool_writing", "create_page"), ("tool_start", "create_page"), ("page", None)]


def test_compatible_stream_names_an_offered_tool_as_soon_as_its_name_is_complete(tmp_path):
    def chunk(**call):
        return "data: " + json.dumps({"choices": [{"delta": {"tool_calls": [{"index": 0, **call}]}}]}) + "\n\n"
    body = (chunk(id="c1", function={"name": "create", "arguments": ""}) + chunk(function={"name": "_page", "arguments": '{"title":'})
            + chunk(function={"arguments": '"提纲"}'}) + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')
    transport = httpx.MockTransport(lambda request: httpx.Response(200, headers={"content-type": "text/event-stream"}, text=body))
    settings = isolated_settings(tmp_path).model_copy(update={
        "llm_api_key": SecretStr("k"), "llm_base_url": "https://llm.test/v1", "llm_model": "m"})

    async def collect():
        return [item async for item in ChatCompletionsChat(settings, transport).stream([], tools)]
    tools = [{"type": "function", "function": {"name": "create_page", "parameters": {"type": "object"}}}]
    assert asyncio.run(collect()) == [
        ("tool_name", "create_page"), ("tool_calls", [{"id": "c1", "name": "create_page", "arguments": '{"title":"提纲"}'}]),
        ("finish", "tool_calls")]
