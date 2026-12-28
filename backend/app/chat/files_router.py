"""下载 AI 生成的文件和学生自己上传的原件。"""

import json
from urllib.parse import quote

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from starlette.concurrency import run_in_threadpool

from app.auth.deps import current_student
from app.services.file_store import FileStore, public
from app.services.office_writers import MIME


def files_router(files: FileStore) -> APIRouter:
    router = APIRouter(prefix="/api/files", tags=["文件"])

    @router.get("/{file_id}")
    async def file_info(file_id: str):
        found = await run_in_threadpool(files.get, file_id, current_student())
        if found is None:
            raise HTTPException(404, "文件不存在或已被删除。")
        return public(found[0])

    @router.get("/{file_id}/origin")
    async def origin(file_id: str):
        """桌面端写回原文件前核对用：改自哪份资料、经过哪些版本。只有 AI 在上传的文件上改出来的才有。"""
        record = await run_in_threadpool(files.record, file_id, current_student())
        if record is None or not record["root_id"]:
            raise HTTPException(404, "这个文件没有对应的原文件。")
        edit = json.loads(record["edit_json"])
        return {"root_id": record["root_id"], "name": record["name"], "sha256": edit["sha256"],
                "lineage": edit["lineage"], "lost": edit.get("lost", [])}

    @router.get("/{file_id}/download")
    async def download(file_id: str):
        found = await run_in_threadpool(files.get, file_id, current_student())
        if found is None:
            raise HTTPException(404, "文件不存在或已被删除。")
        record, data = found
        disposition = f"attachment; filename*=UTF-8''{quote(record['name'])}"
        return Response(data, media_type=MIME.get(record["kind"], "application/octet-stream"),
                        headers={"Content-Disposition": disposition, "Cache-Control": "private, no-store"})

    return router
