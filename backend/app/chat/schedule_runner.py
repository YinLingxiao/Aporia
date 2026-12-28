"""到点运行定时任务：在助理对话里发起一轮，只看、只说，不改任何东西。

一次只跑一个，用户在聊天时先让用户。没跑成的不在聊天里留痕，原因记在任务上。
"""

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from app.chat.schedules import EVENT_TYPE, STAMP, WEEKDAYS, ScheduleStore

logger = logging.getLogger(__name__)

TICK_SECONDS = 20
# 用户刚说完话时先不插话
QUIET_SECONDS = 60
# 刚唤醒的电脑常常还没连上网
RETRY_SECONDS = (60, 300)
CRASHED = "运行到一半时软件关闭了。"


def _clock_text(moment: datetime) -> str:
    return f"{moment:%Y-%m-%d %H:%M} 周{WEEKDAYS[moment.weekday()]}"


class ScheduleRunner:
    def __init__(self, service):
        self.service = service
        self.schedules = ScheduleStore(service.store)
        self.clock = datetime.now  # 测试里换成固定时间

    async def watch(self) -> None:
        while not self.service.closing:
            self.tick()
            await asyncio.sleep(TICK_SECONDS)

    def tick(self) -> None:
        """只在事件循环里调用：检查和发起之间没有 await，不会和用户的消息抢同一个对话。"""
        if self.service.closing:
            return
        try:
            now = self.clock()
            self.recover()
            self.schedules.claim_due(now)
            self.schedules.expire(now)
            if self.schedules.runs("running"):
                return
            for run in self.schedules.runs("pending"):
                if self._start(run, now):
                    return
        except Exception:
            logger.exception("Could not check the scheduled tasks")

    def recover(self) -> None:
        """标着“正在运行”却没有对应回合的：软件中途退出留下的，收拾干净再排一次。"""
        for run in self.schedules.runs("running"):
            active = self.service.active.get(run["conversation_id"])
            if active is not None and active.user_message_id == run["event_id"]:
                continue
            reply = next(iter(self.service.store.replies(run["event_id"])), None)
            if reply is not None and reply["status"] == "complete":
                self.schedules.settle(run["id"], "done", message_id=reply["id"])
                continue
            self.service.store.discard_system_event(run["event_id"], reply["id"] if reply else None)
            self._failed(run, CRASHED)

    def _start(self, run: dict, now: datetime) -> bool:
        service, store = self.service, self.service.store
        if run["not_before"] and run["not_before"] > datetime.now(timezone.utc).isoformat():
            return False
        conversation_id = store.get_or_create_assistant(run["student_id"])
        if service.is_generating(conversation_id):
            return False
        queue = service.streams.listing(conversation_id)
        if queue["items"] and not queue["paused"]:
            return False
        latest = store.last_message_at(conversation_id)
        if not run["manual"] and latest:
            quiet = datetime.now(timezone.utc) - datetime.fromisoformat(latest)
            if quiet < timedelta(seconds=QUIET_SECONDS):
                return False
        planned = datetime.strptime(run["planned_at"], STAMP)
        late = "" if run["manual"] or now - planned < timedelta(minutes=5) else "（原定时间软件没开着，现在补上）"
        content = "\n".join([
            "【定时任务到点】这不是对方刚发来的消息，是对方之前定下、让你到点做的事。",
            f"任务：{run['title']}",
            f"要做的事：{run['task']}",
            f"原定时间：{_clock_text(planned)}{late}",
        ])
        event_id = self.schedules.start(run, conversation_id, content, {"system_event": {
            "type": EVENT_TYPE, "schedule_id": run["schedule_id"], "title": run["title"], "planned_at": run["planned_at"],
        }})
        try:
            service.begin(run["student_id"], conversation_id, event_id, [], detached=True, allow_run_code=False)
        except Exception:
            logger.exception("Could not start the scheduled task %s", run["schedule_id"])
            store.rollback_wake(event_id, None, preempted=True, base_delay=0, max_attempts=1)
            self._failed(run, "没能开始运行，请重试。")
            generation = service.active.get(conversation_id)
            if generation is not None and generation.user_message_id == event_id:
                del service.active[conversation_id]
        return True

    def _failed(self, run: dict, error: str) -> None:
        attempts = run["attempts"] + 1
        if run["manual"] or attempts > len(RETRY_SECONDS):
            self.schedules.settle(run["id"], "failed", error=error, attempts=attempts)
            return
        later = datetime.now(timezone.utc) + timedelta(seconds=RETRY_SECONDS[attempts - 1])
        self.schedules.settle(run["id"], "pending", error=error, attempts=attempts, not_before=later.isoformat())

    # ------------------------------------------------------------------ 一轮的收尾

    def finish(self, generation, text: str) -> bool:
        """正常结束。没什么要说的那一轮不留消息，返回 True 表示消息已经撤掉。"""
        run = self.schedules.run_of_event(generation.user_message_id)
        discarded = generation.silent or not text.strip()
        if discarded:
            self.service.store.discard_system_event(generation.user_message_id, generation.assistant_message_id)
        if run is not None:
            self.schedules.settle(run["id"], "silent" if discarded else "done",
                                  message_id=None if discarded else generation.assistant_message_id)
        return discarded

    def undo(self, generation) -> None:
        """失败、被停止或给用户让路：撤掉这一轮的消息，再决定还跑不跑。"""
        run = self.schedules.run_of_event(generation.user_message_id)
        self.service.store.discard_system_event(generation.user_message_id, generation.assistant_message_id)
        if run is None or run["state"] != "running":
            return
        if generation.preempted or self.service.closing:
            self.schedules.settle(run["id"], "pending")
        elif generation.failure:
            self._failed(run, generation.failure)
        else:
            self.schedules.settle(run["id"], "stopped")

    def delete(self, student_id: str, schedule_id: str) -> None:
        running = [run for run in self.schedules.runs("running") if run["schedule_id"] == schedule_id]
        self.schedules.delete(student_id, schedule_id)
        for run in running:
            generation = self.service.active.get(run["conversation_id"])
            if generation is not None and generation.user_message_id == run["event_id"] and generation.task:
                generation.task.cancel()
