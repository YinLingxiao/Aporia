"""页面的列表、阅读、换版本、改名、删除和导出。"""

import asyncio
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.auth.deps import current_student
from app.chat.pages import PageError, PageStore, without_widgets
from app.chat.store import ChatStore
from app.services.file_store import safe_filename
from app.services.office_writers import MIME, build_docx


class RenamePage(BaseModel):
    title: str = Field(min_length=1, max_length=200)


class UseVersion(BaseModel):
    seq: int = Field(ge=1)


def pages_router(store: ChatStore, pages: PageStore) -> APIRouter:
    router = APIRouter(prefix="/api/pages", tags=["页面"])

    def found(page: dict | None) -> dict:
        if page is None:
            raise HTTPException(404, "页面不存在或已被删除。")
        return page

    def full(page: dict | None) -> dict:
        page = found(page)
        return {**page, "versions": pages.versions(page["id"])}

    @router.get("")
    def list_pages():
        return pages.listing(current_student())

    @router.get("/{page_id}")
    def read_page(page_id: str, seq: int | None = None):
        return full(pages.get(page_id, current_student(), seq))

    @router.patch("/{page_id}")
    def rename_page(page_id: str, body: RenamePage):
        try:
            return full(pages.rename(page_id, current_student(), body.title))
        except PageError as exc:
            raise HTTPException(422, str(exc)) from None

    @router.post("/{page_id}/version")
    def use_version(page_id: str, body: UseVersion):
        """换到某一版。后面的版本先留着，还能换回来；在旧版上再改时才丢掉。"""
        return full(pages.use_version(page_id, current_student(), body.seq))

    @router.post("/{page_id}/conversation")
    def conversation(page_id: str):
        """在页面上说话时用哪段对话：生成它的那段；已经删了就用学习空间的主对话，或新开一段。"""
        student_id = current_student()
        page = found(pages.get(page_id, student_id))
        conversation_id = page["conversation_id"]
        if conversation_id is None:
            subject = store.subject(page["subject_id"], student_id) if page["subject_id"] else None
            conversation_id = (subject.main_conversation_id if subject else None) or store.create_conversation(
                student_id, title=page["title"], problem=None, client_request_id=f"page:{page_id}:{page['updated_at']}")
            pages.attach(page_id, student_id, conversation_id)
        return {"conversation_id": conversation_id}

    @router.delete("/{page_id}", status_code=204)
    def delete_page(page_id: str):
        if not pages.delete(page_id, current_student()):
            raise HTTPException(404, "页面不存在或已被删除。")
        return Response(status_code=204)

    @router.get("/{page_id}/export/{kind}")
    async def export(page_id: str, kind: Literal["docx", "md"], seq: int | None = None):
        page = found(await run_in_threadpool(pages.get, page_id, current_student(), seq))
        title = page["title"]
        if kind == "md":
            data = f"# {title}\n\n{page['content']}\n".encode("utf-8")
        else:
            body = without_widgets(page["content"], "（这里有一张交互图示，请在 Aporia 里打开页面查看。）\n")
            data = await asyncio.to_thread(build_docx, title, body)
        return Response(data, media_type=MIME.get(kind, "text/markdown"), headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(safe_filename(title, kind))}",
            "Cache-Control": "private, no-store"})

    return router
