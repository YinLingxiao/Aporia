"""Conversation uploads and owner-checked file markers for model-facing history."""

import re
from typing import Annotated

from fastapi import APIRouter, File, HTTPException, UploadFile
from starlette.concurrency import run_in_threadpool

from app.auth.deps import current_student
from app.chat.store import ChatStore
from app.services.materials import MAX_UPLOAD_BYTES, MaterialStore

FILE_MARKER = re.compile(r'\[\[file:([^|\]\r\n]+)\|([^\]\r\n]*)\]\]')
ATTACHMENT_LINE = re.compile(r'^（附件：.*）\s*$', re.M)
# 附件所在的那一轮给模型的摘录：本轮所有附件合计约 2.4 万字，单份至少 6000 字
EXCERPT_BUDGET = 24_000
EXCERPT_MIN = 6_000
EARLIER_FILES = 5
# 给模型看的说明：不是「没读到」，而是还没读完
PICTURES_PENDING = ('文件里的图片还在识别，文字已经能用。只涉及文字时直接回答；'
                    '要用到图片里的内容时，用 read_document 读对应的页并把 wait_for_pictures 设为 true，它会等识别完再返回。')


def attachment_router(store: ChatStore, library: MaterialStore) -> APIRouter:
    router = APIRouter(prefix='/api/conversations', tags=['对话附件'])

    @router.post('/{conversation_id}/attachments', status_code=201)
    async def upload_attachment(conversation_id: str, file: Annotated[UploadFile, File()]):
        try:
            student_id = current_student()
            conversation = await run_in_threadpool(store.conversation, conversation_id, student_id)
            if conversation is None:
                raise HTTPException(404, '对话不存在或已删除。')
            subject = await run_in_threadpool(store.conversation_subject, conversation_id)
            data = await file.read(MAX_UPLOAD_BYTES + 1)
            if len(data) > MAX_UPLOAD_BYTES:
                raise HTTPException(413, '单份资料不能超过 100 MB。')
            material = await library.add_upload(student_id, file.filename or '', data, subject.id if subject else None)
            return await run_in_threadpool(library.attachment, material.id, student_id)
        finally:
            await file.close()

    return router


def attachment_query(text: str) -> str:
    """Do not let a filename (e.g. 笔记.xlsx) choose the skill or pollute retrieval."""
    return ATTACHMENT_LINE.sub('', text).strip()


def _leading_files(content: str) -> list[str]:
    found = []
    for line in content.splitlines():
        marker = FILE_MARKER.fullmatch(line.strip())
        if marker and len(found) < 5:
            found.append(marker[1])
        elif line.strip():
            break
    return found


def earlier_attachments(history, library: MaterialStore | None, student_id: str) -> list[dict]:
    """Files from earlier turns, newest first. Their text is gone from the context, but follow-ups still need them.

    For a Thread the caller puts the main line's messages in front, so files shared there are known here too.
    """
    asked = [row for row in history if row['role'] == 'user' and row['status'] != 'failed']
    if library is None or len(asked) < 2:
        return []
    current = set(_leading_files(asked[-1]['content']))
    found = {}
    for row in reversed(asked[:-1]):
        for document_id in _leading_files(row['content']):
            if document_id in current or document_id in found or len(found) >= EARLIER_FILES:
                continue
            info = library.attachment(document_id, student_id)
            if info:
                found[document_id] = {key: info[key] for key in ('id', 'name', 'units', 'unit_label', 'subject_id')}
    return list(found.values())


def prepare_attachment_history(history, library: MaterialStore | None, student_id: str):
    """Copy, never mutate stored messages. Only leading standalone markers attach files.

    Only the latest turn carries excerpts; attaching a file again brings its excerpt back, because the
    text sent with an earlier turn is no longer in the context.
    All other markers are stripped too, so foreign ids and literal inline markers cannot leak.
    """
    cache, result, attached = {}, [], []
    latest_user = next((i for i in range(len(history) - 1, -1, -1) if history[i]['role'] == 'user'), -1)
    # 本轮附件共用一份摘录预算：一份课件尽量整份给模型，多份时平分，每份至少保留一段像样的开头
    leading = 0
    for line in (history[latest_user]['content'].splitlines() if latest_user >= 0 else []):
        if FILE_MARKER.fullmatch(line.strip()):
            leading += 1
        elif line.strip():
            break
    excerpt_limit = max(EXCERPT_MIN, EXCERPT_BUDGET // max(1, min(leading, 5)))

    def lookup(document_id):
        if document_id not in cache:
            cache[document_id] = (library.attachment(document_id, student_id, excerpt=True, excerpt_limit=excerpt_limit)
                                  if library else None)
        return cache[document_id]

    for index, original in enumerate(history):
        row = dict(original)
        leading, count, this_turn = True, 0, set()
        lines = []
        for line in row['content'].splitlines(keepends=True):
            marker = FILE_MARKER.fullmatch(line.strip()) if leading and row['role'] == 'user' else None
            if marker:
                count += 1
                info = lookup(marker[1]) if count <= 5 else None
                if info:
                    lines.append(f"（附件：{info['name']}，{info['units']} {info['unit_label']}）\n")
                    if info['id'] not in this_turn:
                        if index == latest_user:
                            item = {key: info[key] for key in ('id', 'name', 'kind', 'units', 'unit_label', 'outline')}
                            item['chars'] = info.get('chars')
                            item['reading_notes'] = list(info.get('notes') or [])
                            if info.get('recognizing'):
                                item['reading_notes'].append(PICTURES_PENDING)
                            item['excerpt'] = info['excerpt']
                            item['excerpt_complete'] = info.get('excerpt_complete', False)
                            attached.append(item)
                        this_turn.add(info['id'])
                continue
            if line.strip():
                leading = False
            # Non-leading markers are not attachments. Do not expose their raw syntax either.
            lines.append(FILE_MARKER.sub('', line))
        row['content'] = ''.join(lines)
        result.append(row)
    return result, attached


def readable_file_markers(text: str) -> str:
    """Last-resort rendering for transcripts/summaries with no library context."""
    return FILE_MARKER.sub(lambda m: f'（附件：{m[2]}）', text)
