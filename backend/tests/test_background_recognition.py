"""上传后文字马上能用，图片在后台识别；同一张图片不重复识别。"""
import asyncio
import io
import time

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
from pptx import Presentation
from pptx.util import Inches

from app.agent_tools import documents
from app.main import create_app
from app.services.office_readers import Reading
from app.services.pdf_ocr import ocr_pdf
from app.services.slide_images import add_picture_text
from tests.test_acceptance_support import isolated_settings
from tests.test_file_attachments import FakeChat, learning_context, send
from tests.test_pdf_ocr import scanned_pdf
from tests.test_slide_images import Models, reply


def deck(titles, *, colors=None) -> bytes:
    """每页一个标题加一张不同的图。"""
    presentation = Presentation()
    for index, title in enumerate(titles):
        slide = presentation.slides.add_slide(presentation.slide_layouts[5])
        slide.shapes.title.text = title
        image = Image.new("RGB", (640, 400), (colors or [])[index] if colors else (200, 20 * index, 90))
        ImageDraw.Draw(image).text((20, 20), f"picture {index}", fill="black")
        buffer = io.BytesIO()
        image.save(buffer, "PNG")
        buffer.seek(0)
        picture = slide.shapes.add_picture(buffer, Inches(1), Inches(2))
        picture._element.nvPicPr.cNvPr.set("descr", "")
    output = io.BytesIO()
    presentation.save(output)
    return output.getvalue()


class Vision:
    """识图模型：open 之前一直不返回；记下调用次数。"""

    def __init__(self, open_=False):
        self.open = open_
        self.calls = 0
        self.fail = False

    async def _answer(self, _request):
        self.calls += 1
        number = self.calls
        while not self.open:
            await asyncio.sleep(0.01)
        return httpx.Response(500, json={}) if self.fail else reply(f"图里的字{number}")

    async def slides(self, kind, data, reading):
        return await add_picture_text(kind, data, reading, Models(), transport=httpx.MockTransport(self._answer))


@pytest.fixture
def client(tmp_path):
    model = FakeChat()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as result:
        result.model = model
        result.vision = Vision()
        result.library = result.app.state.materials
        result.library.slide_ocr = result.vision.slides
        result.library.vision_ready = lambda: True
        yield result


def upload(client, name="课件.pptx", data=None):
    response = client.post("/api/materials", files={"file": (name, data or deck(["第一页", "第二页"]))})
    assert response.status_code == 201, response.text
    return response.json()


def until_read(client, material_id):
    for _ in range(500):
        info = client.get(f"/api/materials/{material_id}/info").json()
        if not info["recognizing"]:
            return info
        time.sleep(0.01)
    raise AssertionError("图片一直没有识别完")


def test_text_is_usable_at_once_and_pictures_arrive_later_in_page_order(client):
    material = upload(client)
    assert material["recognizing"] is True and material["chunk_count"] == 2
    assert client.get("/api/materials").json()[0]["recognizing"] is True
    info = client.get(f"/api/materials/{material['id']}/info").json()
    assert not any("没有读取" in note for note in info["notes"])  # 还在识别，不能说没读到
    before = client.get(f"/api/materials/{material['id']}/text").json()
    assert [page["page"] for page in before["pages"]] == [1, 2] and "正在识别" in before["notes"][-1]

    client.vision.open = True
    info = until_read(client, material["id"])
    assert any("由识图模型识别" in note for note in info["notes"])
    after = client.get(f"/api/materials/{material['id']}/text").json()
    assert [page["page"] for page in after["pages"]] == [1, 2]
    assert "第一页" in after["pages"][0]["text"] and "图里的字" in after["pages"][0]["text"]
    assert client.get("/api/materials/search", params={"q": "图里的字"}).json()


def test_the_model_is_told_pictures_are_pending_and_can_wait_for_them(client):
    cid = client.post("/api/conversations", json={}).json()["id"]
    info = client.post(f"/api/conversations/{cid}/attachments", files={"file": ("课件.pptx", deck(["甲", "乙"]))}).json()
    assert info["recognizing"] is True
    send(client, cid, f"[[file:{info['id']}|课件.pptx]]\n第二页讲什么", "pending-round-1")
    notes = learning_context(client.model.calls[0])["attached_files"][0]["reading_notes"]
    assert "wait_for_pictures" in notes[-1]

    ctx = type("Ctx", (), {"library": client.library, "files": client.app.state.chat_service.files, "student_id": client.app.state.profile.student_id()})()
    early = documents.read_document({"file_id": info["id"]}, ctx)
    assert "图里的字" not in early and "wait_for_pictures" in early

    async def later():
        waiting = asyncio.create_task(documents.wait_for_pictures({"file_id": info["id"], "wait_for_pictures": True}, ctx))
        await asyncio.sleep(0.05)
        assert not waiting.done()
        client.vision.open = True
        await asyncio.wait_for(waiting, 10)
    asyncio.run(later())
    assert "图里的字" in documents.read_document({"file_id": info["id"]}, ctx)


def test_the_same_file_is_not_recognized_twice_but_failed_pictures_are_retried(client):
    data = deck(["一", "二", "三"])
    client.vision.open, client.vision.fail = True, True
    first = until_read(client, upload(client, data=data)["id"])
    assert any("识别失败" in note for note in first["notes"])
    failed_calls = client.vision.calls

    client.vision.fail = False
    until_read(client, upload(client, data=data)["id"])
    assert client.vision.calls == failed_calls + 3
    info = until_read(client, upload(client, "换个名字.pptx", data)["id"])
    assert client.vision.calls == failed_calls + 3  # 三张都识别过了
    assert any("由识图模型识别" in note for note in info["notes"])


def test_new_content_keeps_the_id_and_only_reads_changed_pictures(client):
    client.vision.open = True
    colors = [(10, 10, 10), (20, 20, 20)]
    material = upload(client, data=deck(["旧标题", "第二页"], colors=colors))
    until_read(client, material["id"])
    assert client.vision.calls == 2

    changed = deck(["新标题", "第二页", "第三页"], colors=[*colors, (30, 30, 30)])
    response = client.put(f"/api/materials/{material['id']}/content", content=changed)
    assert response.status_code == 200 and response.json()["id"] == material["id"]
    until_read(client, material["id"])
    assert client.vision.calls == 3
    text = "\n".join(page["text"] for page in client.get(f"/api/materials/{material['id']}/text").json()["pages"])
    assert "新标题" in text and "旧标题" not in text and text.count("图里的字") == 3
    assert client.get(f"/api/files/{material['id']}/download").content == changed
    # 内容一样就什么都不做；读不懂的内容不会弄丢原来的
    assert client.put(f"/api/materials/{material['id']}/content", content=changed).json()["recognizing"] is False
    assert client.put(f"/api/materials/{material['id']}/content", content=b"broken").status_code == 422
    assert client.get(f"/api/files/{material['id']}/download").content == changed
    assert client.put("/api/materials/material-none/content", content=changed).status_code == 404


def test_deleting_or_moving_while_pictures_are_read(client):
    subject = client.post("/api/subjects", json={"name": "操作系统"}).json()
    gone, moved = upload(client, "删掉.pptx"), upload(client, "移动.pptx", deck(["丙", "丁"], colors=[(1, 2, 3), (4, 5, 6)]))
    assert client.delete(f"/api/materials/{gone['id']}").status_code == 204
    assert client.patch(f"/api/materials/{moved['id']}", json={"subject_id": subject["id"]}).json()["recognizing"] is True
    client.vision.open = True
    until_read(client, moved["id"])
    listed = client.get("/api/materials").json()
    assert [item["id"] for item in listed] == [moved["id"]] and listed[0]["subject_id"] == subject["id"]
    with client.library.store.connection() as db:
        assert db.execute("SELECT COUNT(*) FROM course_chunks WHERE document_id = ?", (gone["id"],)).fetchone()[0] == 0


def test_unfinished_pictures_continue_after_a_restart(tmp_path):
    settings = isolated_settings(tmp_path)
    vision = Vision()
    with TestClient(create_app(settings, chat_model=FakeChat())) as client:
        client.app.state.materials.slide_ocr = vision.slides
        client.app.state.materials.vision_ready = lambda: True
        material = upload(client)
        assert material["recognizing"] is True
    app = create_app(settings, chat_model=FakeChat())
    again = Vision(open_=True)
    app.state.materials.slide_ocr = again.slides
    with TestClient(app) as client:
        until_read(client, material["id"])
        assert again.calls == 2
        assert "图里的字" in client.get(f"/api/materials/{material['id']}/text").json()["pages"][0]["text"]


def test_without_a_vision_model_nothing_is_queued_or_converted(client, monkeypatch):
    import app.services.slide_images as slide_images

    async def unconfigured(kind, data, reading):
        return await add_picture_text(kind, data, reading, Models(configured=False))

    client.library.slide_ocr = unconfigured
    client.library.vision_ready = lambda: False
    monkeypatch.setattr(slide_images, "_to_png", lambda _raw: pytest.fail("没有识图模型时不该转换图片"))
    material = upload(client)
    assert material["recognizing"] is False
    notes = client.get(f"/api/materials/{material['id']}/info").json()["notes"]
    assert any("2 张内容图片" in note and "配置" in note for note in notes)


def test_a_scanned_pdf_waits_for_its_text_and_known_pages_are_reused():
    calls = []

    def answer(_request):
        calls.append(1)
        return reply(f"第{len(calls)}页")

    first = asyncio.run(ocr_pdf(scanned_pdf(), Models(), transport=httpx.MockTransport(answer)))
    second = asyncio.run(ocr_pdf(scanned_pdf(), Models(), transport=httpx.MockTransport(answer), known=first.pictures))
    assert isinstance(second, Reading) and second.pages == first.pages and len(calls) == len(first.pages)


def test_code_files_are_read_as_text_and_keep_their_name(client):
    material = upload(client, "Main.java", "class Main { int depth; }".encode())
    assert material["kind"] == "txt" and material["title"] == "Main.java"
    assert client.get("/api/materials/search", params={"q": "depth"}).json()
    refused = client.post("/api/materials", files={"file": ("程序.exe", b"MZ")})
    assert refused.status_code == 415 and "代码" in refused.json()["detail"]
