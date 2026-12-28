"""后台识图队列：资料的文字先入库可用，图片在这里慢慢识别，完成后并回资料。

整个应用共用一个队列，同时最多处理 WORKERS 份，免得一次拖进十份课件就同时发出几十个识图请求。
应用中途退出时，没识别完的资料在下次启动后接着识别（原件已经保存）。
"""

import asyncio
import logging

logger = logging.getLogger(__name__)
WORKERS = 2


class RecognitionQueue:
    def __init__(self, library, workers: int = WORKERS):
        self.library = library
        self.workers = workers
        self.loop: asyncio.AbstractEventLoop | None = None
        self.gate: asyncio.Semaphore | None = None
        self.jobs: dict[str, asyncio.Task] = {}

    def start(self) -> None:
        """在事件循环里调用一次：开始接任务，并接着做上次没识别完的。"""
        self.loop = asyncio.get_running_loop()
        self.gate = asyncio.Semaphore(self.workers)
        for document_id, student_id in self.library.unfinished_recognition():
            self._put(document_id, student_id)

    @property
    def running(self) -> bool:
        return self.loop is not None

    def enqueue(self, document_id: str, student_id: str) -> None:
        """可以在任何线程里调用。"""
        if self.loop is not None:
            self.loop.call_soon_threadsafe(self._put, document_id, student_id)

    def discard(self, document_id: str) -> None:
        """资料被删除：正在识别的停下来，不再花调用次数。"""
        if self.loop is not None:
            self.loop.call_soon_threadsafe(self._cancel, document_id)

    async def close(self) -> None:
        self.loop = None
        jobs = list(self.jobs.values())
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)

    def _cancel(self, document_id: str) -> None:
        job = self.jobs.get(document_id)
        if job is not None:
            job.cancel()

    def _put(self, document_id: str, student_id: str) -> None:
        if self.loop is None:
            return
        previous = self.jobs.get(document_id)  # 内容被换成新版本时，旧版本的识别作废
        if previous is not None:
            previous.cancel()
        job = self.loop.create_task(self._run(document_id, student_id))
        self.jobs[document_id] = job
        job.add_done_callback(lambda done: self.jobs.pop(document_id, None) if self.jobs.get(document_id) is done else None)

    async def _run(self, document_id: str, student_id: str) -> None:
        async with self.gate:
            try:
                await self.library.recognize_pictures(document_id, student_id)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - 一份失败不能影响队列里的其他资料
                logger.exception("资料图片识别失败")
