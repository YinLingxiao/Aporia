"""定时任务的列表、新建、修改、删除和“现在运行”。"""

from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict

from app.auth.deps import current_student
from app.chat.schedule_runner import ScheduleRunner
from app.chat.schedules import ScheduleError


class SchedulePatch(BaseModel):
    """新建时缺的必填项由 ScheduleStore 报错，说法和助理那边一致。"""

    model_config = ConfigDict(extra="forbid")

    title: str | None = None
    task: str | None = None
    repeat: Literal["once", "daily", "weekly"] | None = None
    time: str | None = None
    date: str | None = None
    weekdays: list[int] | None = None


class ScheduleChange(SchedulePatch):
    enabled: bool | None = None


def schedules_router(runner: ScheduleRunner) -> APIRouter:
    router = APIRouter(prefix="/api/schedules", tags=["定时任务"])
    schedules = runner.schedules

    def refused(exc: Exception) -> HTTPException:
        return HTTPException(404 if isinstance(exc, LookupError) else 422, str(exc))

    # 都是 async：tick 要在事件循环里跑
    @router.get("")
    async def list_schedules():
        return schedules.listing(current_student())

    @router.post("", status_code=201)
    async def create_schedule(body: SchedulePatch):
        try:
            return schedules.create(current_student(), body.model_dump(exclude_none=True), runner.clock())
        except ScheduleError as exc:
            raise refused(exc) from None

    @router.post("/seen", status_code=204)
    async def mark_seen():
        schedules.mark_seen(current_student())

    @router.patch("/{schedule_id}")
    async def change_schedule(schedule_id: str, body: ScheduleChange):
        try:
            return schedules.update(current_student(), schedule_id, body.model_dump(exclude_none=True), runner.clock())
        except (ScheduleError, LookupError) as exc:
            raise refused(exc) from None

    @router.delete("/{schedule_id}", status_code=204)
    async def delete_schedule(schedule_id: str):
        try:
            runner.delete(current_student(), schedule_id)
        except LookupError as exc:
            raise refused(exc) from None

    @router.post("/{schedule_id}/run")
    async def run_now(schedule_id: str):
        """马上跑一次。助理正在回话时先排着，等它说完。"""
        try:
            schedules.request_run(current_student(), schedule_id, runner.clock())
            runner.tick()
            return schedules.get(current_student(), schedule_id)
        except LookupError as exc:
            raise refused(exc) from None

    return router
