"""改动卡片与写回原文件：版本来源、逐条改动、文本编码，以及表格里会丢的内容。"""
import hashlib
import io
import zipfile
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.drawing.image import Image as SheetImage
from PIL import Image

from app.agent_tools import documents
from app.agent_tools.guard import ToolError
from app.main import create_app
from app.services.office_writers import build_docx, build_pptx, lost_parts
from app.services.text_writers import edit_text
from tests.test_acceptance_support import isolated_settings
from tests.test_file_attachments import FakeChat, learning_context, send


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def client(tmp_path):
    model = FakeChat()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as result:
        result.model = model
        result.cid = result.post("/api/conversations", json={}).json()["id"]
        result.ctx = SimpleNamespace(
            files=result.app.state.chat_service.files, library=result.app.state.materials,
            student_id=result.app.state.profile.student_id(), conversation_id=result.cid, generated=[])
        yield result


def attach(client, name, data):
    response = client.post(f"/api/conversations/{client.cid}/attachments", files={"file": (name, data)})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def edit(client, file_id, *operations, **extra):
    documents.edit_document({"file_id": file_id, "operations": list(operations), **extra}, client.ctx)
    return client.ctx.generated[-1]


def test_an_edit_records_where_it_came_from_and_what_changed(client):
    original = build_docx("报告", "# 实验报告\n\n结论：测试通过。")
    material = attach(client, "报告.docx", original)
    first = edit(client, material, {"op": "replace", "find": "测试通过", "replace": "全部测试通过"})
    assert first["name"] == "报告（修改版）.docx" and first["root_id"] == material and first["lost"] == []
    assert first["changes"] == [{"label": "替换「测试通过」1 处", "before": "测试通过", "after": "全部测试通过"}]

    second = edit(client, first["id"], {"op": "append", "markdown": "补充说明"})
    assert second["name"] == "报告（修改版）.docx"
    assert [change["after"] for change in second["changes"]] == ["全部测试通过", "补充说明"]
    origin = client.get(f"/api/files/{second['id']}/origin").json()
    downloaded = {item: client.get(f"/api/files/{item}/download").content for item in (first["id"], second["id"])}
    assert origin["root_id"] == material
    assert origin["lineage"] == [sha(original), sha(downloaded[first["id"]])]
    assert origin["sha256"] == sha(downloaded[second["id"]])
    assert client.get(f"/api/materials/{material}/version").json() == {"sha256": sha(original)}

    # 中间版本被清理后，来源仍然完整
    client.ctx.files.delete(first["id"], client.ctx.student_id)
    assert client.get(f"/api/files/{second['id']}/origin").json() == origin


def test_new_documents_and_uploads_have_no_original(client):
    documents.create_document({"kind": "md", "filename": "笔记", "content": "# 栈"}, client.ctx)
    created = client.ctx.generated[-1]
    assert "root_id" not in created and "changes" not in created
    changed = edit(client, created["id"], {"op": "append", "text": "队列"})
    assert changed["name"] == "笔记（修改版）.md" and "root_id" not in changed
    material = attach(client, "a.txt", b"abc")
    for file_id in (created["id"], material, "file-none"):
        assert client.get(f"/api/files/{file_id}/origin").status_code == 404


def test_the_next_turn_continues_from_the_latest_version(client):
    material = attach(client, "notes.txt", "第一行\n第二行\n".encode())
    first = edit(client, material, {"op": "replace", "find": "第一行", "replace": "标题"})
    second = edit(client, first["id"], {"op": "append", "text": "第三行"})
    send(client, client.cid, "再把标题改短一点", "versions-round-1")
    context = learning_context(client.model.calls[-1])
    assert context["generated_files"] == [{"id": second["id"], "name": second["name"], "edited_from": material}]

    # 写回之后，资料库里的就是最新版本；之后在电脑上又改过也一样
    latest = client.get(f"/api/files/{second['id']}/download").content
    assert client.put(f"/api/materials/{material}/content", content=latest).status_code == 200
    send(client, client.cid, "再加一段", "versions-round-2")
    assert "generated_files" not in learning_context(client.model.calls[-1])


@pytest.mark.parametrize("encoding,bom", [("utf-8", b""), ("gb18030", b""), ("utf-8", b"\xef\xbb\xbf"), ("utf-16-le", b"\xff\xfe")])
def test_text_edits_keep_encoding_bom_and_line_endings(encoding, bom):
    source = "int main() {\r\n    // 入口\r\n    return 0;\r\n}\r\n"
    edited, log = edit_text(bom + source.encode(encoding), [
        {"op": "replace", "find": "    // 入口\n    return 0;", "replace": "    // 程序入口\n    return 1;"},
        {"op": "insert_after", "after": "return 1", "text": "    // 结束"},
        {"op": "append", "text": "// 完\n"},
    ])
    assert edited.startswith(bom)
    assert edited[len(bom):].decode(encoding) == (
        "int main() {\r\n    // 程序入口\r\n    return 1;\r\n    // 结束\r\n}\r\n// 完\r\n")
    assert len(log) == 3


def test_text_edits_must_point_at_one_place(client):
    material = attach(client, "Main.java", b"int a = 1;\nint b = 1;\n")
    for operation in ({"op": "replace", "find": "= 1", "replace": "= 2"}, {"op": "replace", "find": "= 9", "replace": ""},
                      {"op": "delete", "find": "int"}, {"op": "move"}):
        with pytest.raises(ToolError):
            edit(client, material, operation)
    changed = edit(client, material, {"op": "replace", "find": "= 1", "replace": "= 2", "all": True})
    assert changed["name"] == "Main（修改版）.java" and changed["kind"] == "txt"
    assert client.get(f"/api/files/{changed['id']}/download").content == b"int a = 2;\nint b = 2;\n"
    assert "int b = 2" in documents.read_document({"file_id": changed["id"]}, client.ctx)
    renamed = edit(client, material, {"op": "delete", "find": "int b = 1;\n"}, filename="Short.java")
    assert renamed["name"] == "Short.java"


def sheet(*, chart=False, image=False) -> bytes:
    book = Workbook()
    page = book.active
    for row in (["姓名", "成绩"], ["甲", 60], ["乙", 90]):
        page.append(row)
    if chart:
        bars = BarChart()
        bars.add_data(Reference(page, min_col=2, min_row=1, max_row=3), titles_from_data=True)
        page.add_chart(bars, "D2")
    if image:
        buffer = io.BytesIO()
        Image.new("RGB", (40, 40), "red").save(buffer, "PNG")
        buffer.seek(0)
        page.add_image(SheetImage(buffer), "D20")
    output = io.BytesIO()
    book.save(output)
    return output.getvalue()


def with_shape(data: bytes) -> bytes:
    """往表格的绘图里塞一个文本框：openpyxl 保存时会丢掉它。"""
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as source, zipfile.ZipFile(output, "w") as target:
        for name in source.namelist():
            body = source.read(name)
            if name == "xl/drawings/drawing1.xml":
                body = body.replace(b'xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"',
                                    b'xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" '
                                    b'xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"')
                body = body.replace(b"</wsDr>", b'<xdr:absoluteAnchor><xdr:pos x="0" y="0"/><xdr:ext cx="9" cy="9"/><xdr:sp macro="" textlink="">'
                                    b'<xdr:nvSpPr><xdr:cNvPr id="9" name="T"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr/></xdr:sp><xdr:clientData/></xdr:absoluteAnchor></wsDr>')
            target.writestr(name, body)
    return output.getvalue()


def with_part(data: bytes, name: str, body: bytes = b"<x/>") -> bytes:
    output = io.BytesIO(data)
    with zipfile.ZipFile(output, "a") as archive:
        archive.writestr(name, body)
    return output.getvalue()


@pytest.mark.parametrize("name,label", [
    ("xl/threadedComments/threadedComment1.xml", "批注"), ("xl/metadata.xml", "其他内容"), ("xl/embeddings/oleObject1.bin", "其他内容"),
    ("xl/model/item.data", "其他内容"), ("xl/something-new/part1.xml", "其他内容"), ("xl/vbaProject.bin", "宏"),
])
def test_unknown_parts_of_a_spreadsheet_count_as_lost(name, label):
    plain = sheet()
    assert lost_parts(with_part(plain, name), plain) == [label]
    assert lost_parts(with_part(plain, "xl/printerSettings/printerSettings1.bin"), plain) == []


def test_the_card_shows_everything_that_goes_away(client):
    report = attach(client, "报告.docx", build_docx("报告", "第一段有甲，后面还有一整句说明。\n\n第二段。"))
    changed = edit(client, report, {"op": "delete", "find": "甲"})
    assert changed["changes"][0]["before"] == "第一段有甲，后面还有一整句说明。"

    slides = attach(client, "课件.pptx", build_pptx("课件", "## 第一页\n\n- 要点甲\n\n备注：旧备注\n\n## 第二页\n\n- 要点乙"))
    changed = edit(client, slides, {"op": "set_notes", "slide": 2, "text": "新备注"}, {"op": "replace", "find": "要点甲", "replace": "要点丙"},
                   {"op": "append_slides", "markdown": "## 第三页\n\n- 要点丁"}, {"op": "delete_slide", "slide": 2})
    notes, replaced, added, removed = changed["changes"]
    assert (notes["before"], notes["after"]) == ("旧备注", "新备注")
    assert (replaced["before"], replaced["after"]) == ("要点甲", "要点丙")
    assert "第三页" in added["after"] and "要点丙" in removed["before"]


def test_the_total_is_known_even_when_not_every_change_is_listed(client):
    material = attach(client, "数字.txt", b"0\n")
    changed = edit(client, material, *({"op": "append", "text": f"{number}\n"} for number in range(50)))
    changed = edit(client, changed["id"], *({"op": "append", "text": f"{number}\n"} for number in range(20)))
    assert len(changed["changes"]) == 60 and changed["change_count"] == 70


def test_spreadsheets_say_what_would_be_lost(client):
    def resave(data):
        output = io.BytesIO()
        load_workbook(io.BytesIO(data)).save(output)
        return output.getvalue()

    plain, pictured = sheet(), sheet(image=True)
    assert lost_parts(plain, resave(plain)) == [] and lost_parts(pictured, resave(pictured)) == []
    shaped = with_shape(pictured)
    assert b"<xdr:sp " in zipfile.ZipFile(io.BytesIO(shaped)).read("xl/drawings/drawing1.xml")
    assert lost_parts(shaped, resave(shaped)) == ["形状或文本框"]

    material = attach(client, "成绩.xlsx", sheet(chart=True))
    changed = edit(client, material, {"op": "set_cell", "cell": "b2", "value": 75})
    assert changed["lost"] == ["图表"]
    assert changed["changes"] == [{"label": "写入 B2", "before": "60", "after": "75"}]
    again = edit(client, changed["id"], {"op": "append_rows", "rows": [["丙", 80]]})
    told = documents.edit_document({"file_id": changed["id"], "operations": [{"op": "set_cell", "cell": "B3", "value": 1}]}, client.ctx)
    assert "图表没能完整保留" in told and "不能写回原文件" in told
    assert again["lost"] == ["图表"] and again["changes"][-1]["after"] == "丙 | 80"
    assert client.get(f"/api/files/{again['id']}/origin").json()["lost"] == ["图表"]
