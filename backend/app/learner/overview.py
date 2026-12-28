"""Cross-space learning overview (deterministic, no model calls)."""

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone

from app.agenda import store as agenda
from app.chat.history import relative_time
from app.learner.mastery import _timestamp
from app.learner.query import subject_knowledge_mastery

MAX_CANDIDATES = 20
MAX_EVIDENCE = 3
MAX_EVIDENCE_TEXT = 120
DEADLINE_SOON_DAYS = 7

_MASTERY_LEVELS = ("unmastered", "learning", "mastered", "insufficient_evidence")
_MASTERY_RANK = {"unmastered": 0, None: 1, "learning": 2, "insufficient_evidence": 3, "mastered": 4}
_REASON_WEIGHT = {
    "quiz_wrong": 3,
    "repeated_misconception": 3,
    "misconception": 2,
    "deadline_soon": 1,
}


def _now_utc(as_of: datetime | None) -> datetime:
    timestamp = as_of if as_of is not None else datetime.now(timezone.utc)
    return timestamp.replace(tzinfo=timestamp.tzinfo or timezone.utc).astimezone(timezone.utc)


def _parse_date(value: str | None) -> date | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _is_deadline_soon(deadline: str | None, today: date) -> bool:
    parsed = _parse_date(deadline)
    return parsed is not None and today <= parsed <= today + timedelta(days=DEADLINE_SOON_DAYS)


def _deadline_rank(deadline: str | None, today: date) -> int:
    parsed = _parse_date(deadline)
    if parsed is None or parsed < today:
        return 999_999
    return (parsed - today).days


def _is_overdue(scheduled_date: str | None, deadline_date: str | None, today: date) -> bool:
    # Same rule as the agenda page (agendaModel.isOverdue): the deadline only counts when nothing is planned.
    day = _parse_date(scheduled_date) or _parse_date(deadline_date)
    return day is not None and day < today


def _clip(text: str) -> str:
    return text.strip()[:MAX_EVIDENCE_TEXT]


def _evidence_kind(source: str | None) -> str:
    if source == "quiz_attempt":
        return "quiz"
    if source == "inferred":
        return "inferred"
    return "quote"


def _support_key(row) -> str:
    if row["attempt_id"]:
        return f"attempt:{row['attempt_id']}"
    if row["message_id"]:
        return f"message:{row['message_id']}"
    return f"evidence:{row['id']}"


def _format_evidence(entries: list[tuple[datetime, str, int, dict]]) -> tuple[list[dict], datetime | None]:
    if not entries:
        return [], None
    ordered = sorted(entries, key=lambda item: (item[0], item[1], item[2]), reverse=True)
    items = [entry[3] for entry in ordered[:MAX_EVIDENCE]]
    return items, ordered[0][0]


def _estimate_minutes(reasons: list[str], mastery_level: str | None) -> int:
    if "repeated_misconception" in reasons or mastery_level == "unmastered":
        return 20
    return 15


def _priority_score(reasons: list[str], mastery_level: str | None) -> int:
    score = sum(_REASON_WEIGHT.get(reason, 0) for reason in reasons)
    if "low_mastery" in reasons:
        score += 2 if mastery_level == "unmastered" else 1
    return score


def _compute(store, student_id: str, *, as_of: datetime | None = None) -> tuple[str, list[dict], list[dict]]:
    agenda.ensure(store)
    timestamp = _now_utc(as_of)
    today = timestamp.astimezone().date()
    today_str = today.isoformat()

    with store.connection() as db:
        subject_rows = db.execute(
            "SELECT id, name, goal, deadline FROM subjects WHERE student_id = ? ORDER BY created_at, id",
            (student_id,),
        ).fetchall()

    # Drain any pending memory links and reuse the canonical mastery calculation per space.
    points_by_subject: dict[str, list[dict]] = {}
    for row in subject_rows:
        points = subject_knowledge_mastery(store, student_id, row["id"], as_of=timestamp) or []
        points_by_subject[row["id"]] = points

    with store.connection() as db:
        db.execute("BEGIN")
        conv_stats = {
            row["subject_id"]: (row["open_threads"] or 0, row["last_studied_at"])
            for row in db.execute(
                """
                SELECT subject_id,
                       SUM(CASE WHEN kind = 'thread' AND COALESCE(thread_status, 'open') = 'open' THEN 1 ELSE 0 END) AS open_threads,
                       MAX(updated_at) AS last_studied_at
                FROM conversations
                WHERE student_id = ? AND subject_id IS NOT NULL
                GROUP BY subject_id
                """,
                (student_id,),
            )
        }

        open_task_counts: dict[str, int] = defaultdict(int)
        overdue_task_counts: dict[str, int] = defaultdict(int)
        scheduled_kps: set[str] = set()
        scheduled_mems: set[str] = set()
        for row in db.execute(
            """
            SELECT subject_id, scheduled_date, deadline_date, knowledge_id, memory_id
            FROM agenda_tasks
            WHERE student_id = ? AND status = 'open'
            """,
            (student_id,),
        ):
            sid = row["subject_id"]
            if sid:
                open_task_counts[sid] += 1
                if _is_overdue(row["scheduled_date"], row["deadline_date"], today):
                    overdue_task_counts[sid] += 1
            if row["knowledge_id"]:
                scheduled_kps.add(row["knowledge_id"])
            if row["memory_id"]:
                scheduled_mems.add(row["memory_id"])

        open_misc_rows = db.execute(
            """
            SELECT m.id, m.subject_id, m.topic, m.status, p.id AS knowledge_id
            FROM learner_memories m
            LEFT JOIN knowledge_memory_links l ON l.memory_id = m.id
            LEFT JOIN knowledge_points p ON p.id = l.knowledge_id
                AND p.student_id = m.student_id AND p.subject_id = m.subject_id
            WHERE m.student_id = ? AND m.kind = 'misconception' AND m.status != 'resolved'
            ORDER BY m.id
            """,
            (student_id,),
        ).fetchall()

        # Quotes are snapshots that outlive a deleted or moved conversation, so its state does not matter here.
        evidence_rows = db.execute(
            """
            SELECT e.id, e.memory_id, e.quote, e.signal, e.source, e.message_id, e.attempt_id, e.created_at,
                   m.kind, m.status, p.id AS knowledge_id
            FROM learner_memory_evidence e
            JOIN learner_memories m ON m.id = e.memory_id
            LEFT JOIN knowledge_memory_links l ON l.memory_id = m.id
            LEFT JOIN knowledge_points p ON p.id = l.knowledge_id
                AND p.student_id = m.student_id AND p.subject_id = m.subject_id
            WHERE m.student_id = ?
              AND m.kind IN ('misconception', 'mastery')
            ORDER BY e.id
            """,
            (student_id,),
        ).fetchall()

        quiz_rows = db.execute(
            """
            SELECT a.id, a.correct, a.created_at, a.rowid AS seq, l.knowledge_id
            FROM knowledge_quiz_links l
            JOIN quiz_attempts a ON a.id = l.attempt_id
            JOIN conversations c ON c.id = a.conversation_id
            JOIN knowledge_points p ON p.id = l.knowledge_id
            WHERE c.student_id = p.student_id AND c.subject_id = p.subject_id
              AND p.student_id = ?
            ORDER BY a.rowid
            """,
            (student_id,),
        ).fetchall()

    subjects_by_id = {row["id"]: row for row in subject_rows}
    open_misc_by_kp: dict[str, list] = defaultdict(list)
    open_misc_by_subject: dict[str, int] = defaultdict(int)
    unlinked_misc: list = []
    open_misc_ids: set[str] = set()
    for row in open_misc_rows:
        open_misc_ids.add(row["id"])
        if row["subject_id"] in subjects_by_id:
            open_misc_by_subject[row["subject_id"]] += 1
        if row["knowledge_id"]:
            open_misc_by_kp[row["knowledge_id"]].append(row)
        else:
            unlinked_misc.append(row)

    quiz_by_kp: dict[str, list[tuple[datetime, int, str, bool, str]]] = defaultdict(list)
    quiz_attempt_ids_by_kp: dict[str, set[str]] = defaultdict(set)
    for row in quiz_rows:
        ts = _timestamp(row["created_at"])
        if ts is None or ts > timestamp:
            continue
        pid = row["knowledge_id"]
        quiz_by_kp[pid].append((ts, row["seq"], row["id"], bool(row["correct"]), row["created_at"]))
        quiz_attempt_ids_by_kp[pid].add(row["id"])

    kp_support_keys: dict[str, set[str]] = defaultdict(set)
    mem_support_keys: dict[str, set[str]] = defaultdict(set)
    kp_primary_ev: dict[str, list[tuple[datetime, str, int, dict]]] = defaultdict(list)
    kp_fallback_ev: dict[str, list[tuple[datetime, str, int, dict]]] = defaultdict(list)
    mem_ev: dict[str, list[tuple[datetime, str, int, dict]]] = defaultdict(list)

    for row in evidence_rows:
        ts = _timestamp(row["created_at"])
        if ts is None or ts > timestamp:
            continue
        mid = row["memory_id"]
        pid = row["knowledge_id"]
        source = row["source"]
        text = _clip(row["quote"] or "")
        is_open_misc = mid in open_misc_ids

        if row["signal"] == "supports" and is_open_misc:
            key = _support_key(row)
            mem_support_keys[mid].add(key)
            if pid:
                kp_support_keys[pid].add(key)

        if not text:
            continue
        entry = (ts, row["created_at"], row["id"], {
            "kind": _evidence_kind(source),
            "text": text,
            "created_at": row["created_at"],
        })
        if is_open_misc and row["signal"] == "supports":
            mem_ev[mid].append(entry)
            if pid:
                # Skip quiz_attempt duplicates already represented directly from quiz_attempts.
                if source != "quiz_attempt" or row["attempt_id"] not in quiz_attempt_ids_by_kp[pid]:
                    kp_primary_ev[pid].append(entry)
        elif pid and (
            (row["kind"] == "misconception" and row["signal"] == "supports")
            or (row["kind"] == "mastery" and (row["signal"] == "contradicts" or row["status"] == "uncertain"))
        ):
            kp_fallback_ev[pid].append(entry)

    spaces: list[dict] = []
    candidates: list[tuple[tuple, dict]] = []

    for subject in subject_rows:
        sid = subject["id"]
        sname = subject["name"]
        deadline = subject["deadline"]
        deadline_soon = _is_deadline_soon(deadline, today)
        dl_rank = _deadline_rank(deadline, today)
        points = points_by_subject[sid]

        counts = {level: 0 for level in _MASTERY_LEVELS}
        for point in points:
            counts[point["level"]] += 1

        open_threads, last_studied_at = conv_stats.get(sid, (0, None))
        spaces.append({
            "id": sid,
            "name": sname,
            "goal": subject["goal"] or "",
            "deadline": deadline,
            "last_studied_at": last_studied_at,
            "points": {"total": len(points), **counts},
            "open_misconceptions": open_misc_by_subject[sid],
            "open_threads": open_threads,
            "open_tasks": open_task_counts[sid],
            "overdue_tasks": overdue_task_counts[sid],
        })

        for point in points:
            pid = point["id"]
            level = point["level"]
            linked_miscs = [row for row in open_misc_by_kp[pid] if mem_support_keys[row["id"]]]
            attempts = quiz_by_kp[pid]
            latest_attempt = max(attempts, key=lambda a: (a[0], a[1], a[2])) if attempts else None
            quiz_wrong = latest_attempt is not None and not latest_attempt[3]
            has_misc = bool(linked_miscs)
            repeated_misc = len(kp_support_keys[pid]) >= 2
            low_mastery = level in ("unmastered", "learning")

            reasons: list[str] = []
            if quiz_wrong:
                reasons.append("quiz_wrong")
            if repeated_misc:
                reasons.append("repeated_misconception")
            elif has_misc:
                reasons.append("misconception")
            if low_mastery:
                reasons.append("low_mastery")
            if not reasons:
                continue
            if deadline_soon:
                reasons.append("deadline_soon")

            ev_entries = list(kp_primary_ev[pid])
            wrong_text = _clip(f"微测答错：{point['name']}")
            for ts, seq, aid, correct, created_at in attempts:
                if not correct:
                    ev_entries.append((ts, created_at, seq, {
                        "kind": "quiz",
                        "text": wrong_text,
                        "created_at": created_at,
                    }))
            if not ev_entries:
                ev_entries = kp_fallback_ev[pid]
            evidence, latest_ev = _format_evidence(ev_entries)
            if not evidence:
                continue

            scheduled = pid in scheduled_kps or any(mid in scheduled_mems for mid in point["memory_ids"])
            candidate = {
                "id": f"kp:{pid}",
                "subject_id": sid,
                "subject_name": sname,
                "topic": point["name"],
                "knowledge_id": pid,
                "memory_id": None,
                "reasons": reasons,
                "mastery_level": level,
                "evidence": evidence,
                "minutes": _estimate_minutes(reasons, level),
                "scheduled": scheduled,
            }
            sort_key = (
                scheduled,
                -_priority_score(reasons, level),
                dl_rank,
                _MASTERY_RANK[level],
                -(latest_ev.timestamp() if latest_ev else float("-inf")),
                candidate["topic"],
                candidate["id"],
            )
            candidates.append((sort_key, candidate))

    for row in unlinked_misc:
        mid = row["id"]
        subject = subjects_by_id.get(row["subject_id"])
        sid = subject["id"] if subject else None
        sname = subject["name"] if subject else None
        deadline = subject["deadline"] if subject else None
        deadline_soon = _is_deadline_soon(deadline, today)
        dl_rank = _deadline_rank(deadline, today)

        reasons = ["repeated_misconception" if len(mem_support_keys[mid]) >= 2 else "misconception"]
        if deadline_soon:
            reasons.append("deadline_soon")

        evidence, latest_ev = _format_evidence(mem_ev[mid])
        if not evidence:
            continue
        scheduled = mid in scheduled_mems
        candidate = {
            "id": f"mem:{mid}",
            "subject_id": sid,
            "subject_name": sname,
            "topic": row["topic"],
            "knowledge_id": None,
            "memory_id": mid,
            "reasons": reasons,
            "mastery_level": None,
            "evidence": evidence,
            "minutes": _estimate_minutes(reasons, None),
            "scheduled": scheduled,
        }
        sort_key = (
            scheduled,
            -_priority_score(reasons, None),
            dl_rank,
            _MASTERY_RANK[None],
            -(latest_ev.timestamp() if latest_ev else float("-inf")),
            candidate["topic"],
            candidate["id"],
        )
        candidates.append((sort_key, candidate))

    candidates.sort(key=lambda item: item[0])
    return today_str, spaces, [item[1] for item in candidates]


def learning_overview(store, student_id: str, *, as_of: datetime | None = None) -> dict:
    """Return cross-space stats and top prioritized study candidates for one student."""
    today, spaces, candidates = _compute(store, student_id, as_of=as_of)
    return {
        "today": today,
        "spaces": spaces,
        "candidates": candidates[:MAX_CANDIDATES],
    }


def space_detail(store, student_id: str, subject_id: str) -> dict | None:
    """One space for the assistant to read: its notes, every point's level and its threads. None when it is not theirs."""
    subject = store.subject(subject_id, student_id)
    if subject is None:
        return None
    points = subject_knowledge_mastery(store, student_id, subject_id) or []
    # Weakest first, so trimming to fit drops what is already mastered.
    points = sorted(points, key=lambda point: (_MASTERY_RANK[point["level"]], point["sort_order"], point["name"]))
    return {
        "space": {"id": subject.id, "name": subject.name, "goal": subject.goal or "", "deadline": subject.deadline,
                  "main_conversation_id": subject.main_conversation_id},
        "memory_md": store.space_memory_entries(student_id, subject_id),
        "threads": [{"conversation_id": item.id, "title": item.title,
                     "status": item.thread_status or "open", "when": relative_time(item.updated_at)}
                    for item in store.threads(subject_id, student_id) or []],
        "points": [{"name": point["name"], "level": point["level"]} for point in points],
    }


def find_candidates(store, student_id: str, ids: list[str], *, as_of: datetime | None = None) -> dict[str, dict]:
    """Recompute candidates and return only the requested ids that are still valid."""
    if not ids:
        return {}
    _, _, candidates = _compute(store, student_id, as_of=as_of)
    by_id = {candidate["id"]: candidate for candidate in candidates}
    return {candidate_id: by_id[candidate_id] for candidate_id in ids if candidate_id in by_id}
