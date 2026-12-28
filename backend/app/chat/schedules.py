"""定时任务：用户定好时间和要做的事，到点由助理在后台看一遍、说几句。

时间一律是电脑的本地时间（`YYYY-MM-DDTHH:MM`），和日程一致。任务归用户所有，不挂在助理对话上，
清空聊天不会丢任务。每次到点记一条 run：先在一个事务里把下次时间往后推并记下 run，再去运行，
所以同一个时间点不会跑两遍。
"""

import json
import logging
import re
import sqlite3
from datetime import date, datetime, timedelta
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from app.memory.store import new_id, now as utc_now

logger = logging.getLogger(__name__)

EVENT_TYPE = "scheduled_task"
STAMP = "%Y-%m-%dT%H:%M"
MAX_ACTIVE = 20
MAX_TITLE = 40
MAX_TASK = 2000
KEEP_RUNS = 20
EXCERPT = 140
# 当天错过的补一次；刚过零点时，前一天深夜的也算
LATE_GRACE = timedelta(hours=2)
WEEKDAYS = "一二三四五六日"


class ScheduleError(ValueError):
    """任务存不下来，原因写给用户或模型看。"""


class ScheduleInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    title: str = Field(default="", max_length=200)
    task: str = Field(min_length=1, max_length=MAX_TASK)
    repeat: Literal["once", "daily", "weekly"]
    time: str
    date: str | None = None
    weekdays: list[int] = Field(default_factory=list)  # 1 是周一，7 是周日

    @field_validator("time")
    @classmethod
    def _time(cls, value: str) -> str:
        if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", value):
            raise ValueError("时间要写成 HH:MM，例如 08:00")
        return value

    @field_validator("date")
    @classmethod
    def _date(cls, value: str | None) -> str | None:
        if value in (None, ""):
            return None
        try:
            return date.fromisoformat(value).isoformat()
        except ValueError:
            raise ValueError("日期要写成 YYYY-MM-DD") from None

    @field_validator("weekdays")
    @classmethod
    def _weekdays(cls, value: list[int]) -> list[int]:
        if any(day not in range(1, 8) for day in value):
            raise ValueError("星期用 1 到 7 表示，1 是周一")
        return sorted(set(value))

    @model_validator(mode="after")
    def _shape(self):
        if self.repeat == "once" and not self.date:
            raise ValueError("只运行一次的任务要写明日期")
        if self.repeat == "weekly" and not self.weekdays:
            raise ValueError("每周的任务要选至少一天")
        if self.repeat != "once":
            self.date = None
        if self.repeat != "weekly":
            self.weekdays = []
        self.title = (re.sub(r"\s+", " ", self.title) or re.sub(r"\s+", " ", self.task))[:MAX_TITLE]
        return self


def next_run(repeat: str, time: str, after: datetime, *, on: str | None = None,
             weekdays: list[int] | tuple[int, ...] = ()) -> datetime | None:
    """`after` 之后（不含）的下一次运行时间；没有了就是 None。"""
    if repeat == "once":
        planned = datetime.strptime(f"{on}T{time}", STAMP)
        return planned if planned > after else None
    clock = datetime.strptime(time, "%H:%M").time()
    for ahead in range(8):
        planned = datetime.combine(after.date() + timedelta(days=ahead), clock)
        if planned > after and (repeat == "daily" or planned.isoweekday() in weekdays):
            return planned
    return None


def still_worth_running(planned: datetime, now: datetime) -> bool:
    return planned.date() == now.date() or now - planned <= LATE_GRACE


def when_text(schedule: dict) -> str:
    if schedule["repeat"] == "once":
        return f"{schedule['date']} {schedule['time']}"
    if schedule["repeat"] == "daily" or len(schedule["weekdays"]) == 7:
        return f"每天 {schedule['time']}"
    return f"每周{'、'.join(WEEKDAYS[day - 1] for day in schedule['weekdays'])} {schedule['time']}"


def ensure(db: sqlite3.Connection) -> None:
    db.execute("""
        CREATE TABLE IF NOT EXISTS assistant_schedules (
            id TEXT PRIMARY KEY, student_id TEXT NOT NULL,
            title TEXT NOT NULL, task TEXT NOT NULL, repeat TEXT NOT NULL, time TEXT NOT NULL,
            date TEXT, weekdays TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1,
            next_run_at TEXT, source_message_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )
    """)
    db.execute("CREATE INDEX IF NOT EXISTS idx_schedules_due ON assistant_schedules(enabled, next_run_at)")
    # state: pending 等着跑 / running / done / silent 看过了没什么要说 / failed / missed / stopped
    db.execute("""
        CREATE TABLE IF NOT EXISTS schedule_runs (
            id TEXT PRIMARY KEY,
            schedule_id TEXT NOT NULL REFERENCES assistant_schedules(id) ON DELETE CASCADE,
            student_id TEXT NOT NULL, planned_at TEXT NOT NULL, state TEXT NOT NULL,
            manual INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, not_before TEXT,
            error TEXT, conversation_id TEXT, event_id TEXT, message_id TEXT,
            seen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, finished_at TEXT
        )
    """)
    db.execute("CREATE INDEX IF NOT EXISTS idx_schedule_runs ON schedule_runs(schedule_id, created_at)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_schedule_runs_state ON schedule_runs(state)")


def rollback_message(db: sqlite3.Connection, message_id: str) -> None:
    """重新生成一条回复前，去掉旧回复建的任务，免得同一句话建出两份。"""
    db.execute("DELETE FROM assistant_schedules WHERE source_message_id = ?", (message_id,))


def _validated(data: dict) -> ScheduleInput:
    try:
        return ScheduleInput.model_validate(data)
    except ValidationError as exc:
        problem = exc.errors()[0]
        if problem["type"] == "value_error":
            raise ScheduleError(str(problem["ctx"]["error"])) from None
        field = ".".join(str(part) for part in problem["loc"]) or "参数"
        raise ScheduleError({"task": "要写清楚到点做什么，最多 2000 字"}.get(field, f"{field} 填得不对")) from None


TIMING = ("repeat", "time", "date", "weekdays")


class ScheduleStore:
    def __init__(self, store):
        self.store = store

    # ------------------------------------------------------------------ 任务

    def _schedule(self, db: sqlite3.Connection, row: sqlite3.Row) -> dict:
        run = db.execute("SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
                         (row["id"],)).fetchone()
        excerpt = ""
        if run is not None and run["message_id"] and not run["seen"]:  # 系统通知里显示的那几句
            reply = db.execute("SELECT content FROM conversation_messages WHERE id = ?", (run["message_id"],)).fetchone()
            excerpt = re.sub(r"\s+", " ", re.sub(r"[*`#>]+", "", reply["content"])).strip() if reply else ""
            excerpt = excerpt if len(excerpt) <= EXCERPT else excerpt[:EXCERPT - 1] + "…"
        return {
            "id": row["id"], "title": row["title"], "task": row["task"], "repeat": row["repeat"], "time": row["time"],
            "date": row["date"], "weekdays": json.loads(row["weekdays"]), "enabled": bool(row["enabled"]),
            "next_run_at": row["next_run_at"], "created_at": row["created_at"],
            "last_run": {
                **{key: run[key] for key in ("id", "state", "planned_at", "error", "message_id", "finished_at")},
                "manual": bool(run["manual"]), "seen": bool(run["seen"]), "excerpt": excerpt,
            } if run is not None else None,
        }

    def _owned(self, db: sqlite3.Connection, student_id: str, schedule_id: str) -> sqlite3.Row:
        row = db.execute("SELECT * FROM assistant_schedules WHERE id = ? AND student_id = ?",
                         (schedule_id, student_id)).fetchone()
        if row is None:
            raise LookupError("这个定时任务不存在或已被删除。")
        return row

    def listing(self, student_id: str) -> list[dict]:
        """接下来先跑的排前面，停下的和跑完的排后面。"""
        with self.store.connection() as db:
            rows = db.execute(
                "SELECT * FROM assistant_schedules WHERE student_id = ? "
                "ORDER BY next_run_at IS NULL, next_run_at, updated_at DESC", (student_id,)).fetchall()
            return [self._schedule(db, row) for row in rows]

    def get(self, student_id: str, schedule_id: str) -> dict:
        with self.store.connection() as db:
            return self._schedule(db, self._owned(db, student_id, schedule_id))

    def _check_room(self, db: sqlite3.Connection, student_id: str) -> None:
        active = db.execute("SELECT COUNT(*) FROM assistant_schedules WHERE student_id = ? AND next_run_at IS NOT NULL",
                            (student_id,)).fetchone()[0]
        if active >= MAX_ACTIVE:
            raise ScheduleError(f"最多同时开着 {MAX_ACTIVE} 个定时任务，先停掉或删掉用不着的。")

    @staticmethod
    def _next(fields: ScheduleInput, now: datetime) -> str:
        planned = next_run(fields.repeat, fields.time, now, on=fields.date, weekdays=fields.weekdays)
        if planned is None:
            raise ScheduleError("这个时间已经过了，换一个以后的时间。")
        return planned.strftime(STAMP)

    def create(self, student_id: str, data: dict, now: datetime, *, source_message_id: str | None = None) -> dict:
        fields = _validated(data)
        planned = self._next(fields, now)
        schedule_id, stamp = new_id("schedule"), utc_now()
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            self._check_room(db, student_id)
            db.execute(
                "INSERT INTO assistant_schedules(id, student_id, title, task, repeat, time, date, weekdays, enabled, "
                "next_run_at, source_message_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
                (schedule_id, student_id, fields.title, fields.task, fields.repeat, fields.time, fields.date,
                 json.dumps(fields.weekdays), planned, source_message_id, stamp, stamp))
        return self.get(student_id, schedule_id)

    def update(self, student_id: str, schedule_id: str, changes: dict, now: datetime) -> dict:
        changes = dict(changes)
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = self._owned(db, student_id, schedule_id)
            enabled = bool(changes.pop("enabled", row["enabled"]))
            before = {**{key: row[key] for key in ("title", "task", "repeat", "time", "date")},
                      "weekdays": json.loads(row["weekdays"])}
            # 标题是从内容里截的，内容换了就跟着换
            if "task" in changes and "title" not in changes and row["title"] == re.sub(r"\s+", " ", row["task"])[:MAX_TITLE]:
                changes["title"] = ""
            fields = _validated({**before, **changes})
            moved = any(getattr(fields, key) != before[key] for key in TIMING) or enabled != bool(row["enabled"])
            planned = row["next_run_at"]
            if moved:
                planned = self._next(fields, now) if enabled else None
                if planned and not row["next_run_at"]:
                    self._check_room(db, student_id)
                db.execute("DELETE FROM schedule_runs WHERE schedule_id = ? AND state = 'pending'", (schedule_id,))
            db.execute(
                "UPDATE assistant_schedules SET title = ?, task = ?, repeat = ?, time = ?, date = ?, weekdays = ?, "
                "enabled = ?, next_run_at = ?, source_message_id = NULL, updated_at = ? WHERE id = ?",
                (fields.title, fields.task, fields.repeat, fields.time, fields.date, json.dumps(fields.weekdays),
                 int(enabled), planned, utc_now(), schedule_id))
        return self.get(student_id, schedule_id)

    def delete(self, student_id: str, schedule_id: str) -> None:
        with self.store.connection() as db:
            self._owned(db, student_id, schedule_id)
            db.execute("DELETE FROM assistant_schedules WHERE id = ?", (schedule_id,))

    # ------------------------------------------------------------------ 到点

    def _add_run(self, db: sqlite3.Connection, schedule: sqlite3.Row, planned: str, state: str, manual: bool) -> None:
        stamp = utc_now()
        db.execute(
            "INSERT INTO schedule_runs(id, schedule_id, student_id, planned_at, state, manual, created_at, finished_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (new_id("run"), schedule["id"], schedule["student_id"], planned, state, int(manual), stamp,
             stamp if state == "missed" else None))
        db.execute(
            "DELETE FROM schedule_runs WHERE schedule_id = ? AND state NOT IN ('pending', 'running') AND id NOT IN "
            "(SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)",
            (schedule["id"], schedule["id"], KEEP_RUNS))

    def claim_due(self, now: datetime) -> None:
        with self.store.connection() as db:
            rows = db.execute("SELECT * FROM assistant_schedules WHERE enabled = 1 AND next_run_at <= ?",
                              (now.strftime(STAMP),)).fetchall()
        for row in rows:
            try:
                self._claim(row, now)
            except Exception:
                logger.exception("Could not claim the scheduled task %s", row["id"])

    def _claim(self, row: sqlite3.Row, now: datetime) -> None:
        def following(after: datetime) -> datetime | None:
            return next_run(row["repeat"], row["time"], after, on=row["date"], weekdays=json.loads(row["weekdays"]))

        # 关机几天后打开，只看最近的那一次，不把错过的都补一遍
        planned = datetime.strptime(row["next_run_at"], STAMP)
        while (later := following(planned)) and later <= now:
            planned = later
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            claimed = db.execute(
                "UPDATE assistant_schedules SET next_run_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ?",
                (later.strftime(STAMP) if later else None, row["id"], row["next_run_at"])).rowcount
            waiting = db.execute("SELECT 1 FROM schedule_runs WHERE schedule_id = ? AND state IN ('pending', 'running')",
                                 (row["id"],)).fetchone()
            if claimed and not waiting:
                self._add_run(db, row, planned.strftime(STAMP),
                              "pending" if still_worth_running(planned, now) else "missed", False)

    def expire(self, now: datetime) -> None:
        """一直没等到机会跑（一直在聊天、一直连不上）的，过了当天就算了。"""
        for run in self.runs("pending"):
            if not still_worth_running(datetime.strptime(run["planned_at"], STAMP), now):
                self.settle(run["id"], "failed" if run["error"] else "missed", error=run["error"])

    def request_run(self, student_id: str, schedule_id: str, now: datetime) -> None:
        """“现在运行”：已经在等或在跑的不再加一次。"""
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = self._owned(db, student_id, schedule_id)
            waiting = db.execute("SELECT id, state FROM schedule_runs WHERE schedule_id = ? "
                                 "AND state IN ('pending', 'running')", (schedule_id,)).fetchone()
            if waiting is None:
                self._add_run(db, row, now.strftime(STAMP), "pending", True)
            elif waiting["state"] == "pending":
                db.execute("UPDATE schedule_runs SET manual = 1, not_before = NULL, planned_at = ? WHERE id = ?",
                           (now.strftime(STAMP), waiting["id"]))

    def runs(self, state: str) -> list[dict]:
        with self.store.connection() as db:
            return [dict(row) for row in db.execute(
                "SELECT r.*, s.title, s.task FROM schedule_runs r JOIN assistant_schedules s ON s.id = r.schedule_id "
                "WHERE r.state = ? ORDER BY r.manual DESC, r.planned_at, r.rowid", (state,))]

    def run_of_event(self, event_id: str) -> dict | None:
        with self.store.connection() as db:
            row = db.execute("SELECT * FROM schedule_runs WHERE event_id = ?", (event_id,)).fetchone()
            return dict(row) if row else None

    def start(self, run: dict, conversation_id: str, content: str, meta: dict) -> str:
        """写入隐藏的“到点了”消息，同一个事务里把 run 标成正在运行。"""
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            event_id = self.store._insert(db, conversation_id, role="user", kind="text", content=content,
                                          status="complete", meta=meta)
            db.execute("UPDATE schedule_runs SET state = 'running', conversation_id = ?, event_id = ? WHERE id = ?",
                       (conversation_id, event_id, run["id"]))
            return event_id

    def settle(self, run_id: str, state: str, *, error: str | None = None, message_id: str | None = None,
               attempts: int | None = None, not_before: str | None = None) -> None:
        waiting = state == "pending"
        with self.store.connection() as db:
            db.execute(
                "UPDATE schedule_runs SET state = ?, error = ?, message_id = ?, attempts = COALESCE(?, attempts), "
                "not_before = ?, event_id = CASE WHEN ? THEN NULL ELSE event_id END, finished_at = ? WHERE id = ?",
                (state, error, message_id, attempts, not_before, int(waiting), None if waiting else utc_now(), run_id))

    def mark_seen(self, student_id: str) -> None:
        with self.store.connection() as db:
            db.execute("UPDATE schedule_runs SET seen = 1 WHERE student_id = ? AND seen = 0 "
                       "AND state NOT IN ('pending', 'running')", (student_id,))
