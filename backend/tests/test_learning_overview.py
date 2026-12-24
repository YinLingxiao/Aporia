"""Cross-space learning overview and candidate lookup."""

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pytest

from app.agenda import store as agenda_store
from app.chat.quizzes import seal_quizzes
from app.chat.store import ChatStore
from app.learner.overview import MAX_CANDIDATES, find_candidates, learning_overview
from app.learner.query import subject_knowledge_mastery
from app.learner.store import create_knowledge_point
from app.memory.store import Store
from app.services.materials import MaterialStore
from tests.test_quizzes import QUIZ, block

# Fixed local noon avoids midnight timezone skew across hosts.
AS_OF = datetime.now().replace(hour=12, minute=0, second=0, microsecond=0).astimezone(timezone.utc)
TODAY = AS_OF.astimezone().date()


def make_store(tmp_path) -> ChatStore:
    raw = Store(tmp_path / "overview.sqlite3")
    raw.initialize()
    MaterialStore(raw).initialize()
    store = ChatStore(raw)
    store.initialize()
    return store


def add_memory(
    store: ChatStore,
    student_id: str,
    subject_id: str | None,
    topic: str,
    *,
    mem_id: str | None = None,
    kind: str = "misconception",
    status: str = "suspected",
    quotes: list[tuple[str, str]] | None = None,
    signal: str = "supports",
    source: str = "message_quote",
    conversation_id: str | None = None,
    message_ids: list[str | None] | None = None,
) -> str:
    mem_id = mem_id or f"mem-{student_id}-{subject_id or 'global'}-{topic}-{status}"
    created = (quotes[0][1] if quotes else (AS_OF - timedelta(days=2)).isoformat())
    updated = (quotes[-1][1] if quotes else created)
    with store.connection() as db:
        db.execute(
            """
            INSERT INTO learner_memories
            (id, student_id, subject_id, kind, topic, summary, status, confidence, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, '摘要', ?, 0.7, ?, ?)
            """,
            (mem_id, student_id, subject_id, kind, topic, status, created, updated),
        )
        for index, (quote, ts) in enumerate(quotes or []):
            msg_id = message_ids[index] if message_ids and index < len(message_ids) else None
            db.execute(
                """
                INSERT INTO learner_memory_evidence
                (memory_id, conversation_id, message_id, quote, reason, signal, source, created_at)
                VALUES (?, ?, ?, ?, '依据', ?, ?, ?)
                """,
                (mem_id, conversation_id, msg_id, quote, signal, source, ts),
            )
    return mem_id


def add_quiz_attempt(
    store: ChatStore,
    student_id: str,
    subject,
    topic: str,
    *,
    correct: bool,
    created_at: str,
    suffix: str,
) -> str:
    main = subject.main_conversation_id
    user_id = store.add_user_message(main, f"出题 {suffix}", f"q-req-{suffix}")
    reply_id = store.start_reply(main, user_id, [])
    widget = {**QUIZ, "topic": topic}
    sealed = seal_quizzes(block(widget), reply_id, main, store)
    store.finish_reply(reply_id, content=sealed, status="complete")
    quiz_id = f"{reply_id}:0"
    from app.chat.quizzes import QuizStore

    # Answer index 1 is correct in tests.test_quizzes.QUIZ.
    result = QuizStore(store).submit(quiz_id, student_id, f"act-{suffix}", 1 if correct else 0)
    assert result["correct"] is correct
    with store.connection() as db:
        db.execute("UPDATE quiz_attempts SET created_at = ? WHERE id = ?", (created_at, result["attempt_id"]))
    return result["attempt_id"]


def test_empty_db_and_empty_space_without_agenda_table(tmp_path):
    store = make_store(tmp_path)
    with store.connection() as db:
        assert db.execute("SELECT 1 FROM sqlite_master WHERE name = 'agenda_tasks'").fetchone() is None

    empty = learning_overview(store, "stu-a", as_of=AS_OF)
    assert empty == {"today": TODAY.isoformat(), "spaces": [], "candidates": []}

    subject = store.create_subject("stu-a", "高数", "", "", goal="期末考", deadline="not-a-date")
    result = learning_overview(store, "stu-a", as_of=AS_OF)
    assert result["today"] == TODAY.isoformat()
    assert result["candidates"] == []
    assert len(result["spaces"]) == 1
    space = result["spaces"][0]
    assert space["id"] == subject.id
    assert space["name"] == "高数"
    assert space["goal"] == "期末考"
    assert space["deadline"] == "not-a-date"
    assert space["points"] == {
        "total": 0, "unmastered": 0, "learning": 0, "mastered": 0, "insufficient_evidence": 0,
    }
    assert space["open_misconceptions"] == 0
    assert space["open_threads"] == 0
    assert space["open_tasks"] == 0
    assert space["overdue_tasks"] == 0
    assert space["last_studied_at"] is not None


def test_space_stats_and_cross_student_isolation(tmp_path):
    store = make_store(tmp_path)
    soon = (TODAY + timedelta(days=3)).isoformat()
    yesterday = (TODAY - timedelta(days=1)).isoformat()
    tomorrow = (TODAY + timedelta(days=1)).isoformat()

    ds = store.create_subject("stu-a", "数据结构", "", "", deadline=soon)
    other_ds = store.create_subject("stu-b", "别的学生空间", "", "", deadline=soon)

    # Open thread and resolved thread for stu-a (give t1 a message so create_thread doesn't reuse it).
    t1 = store.create_thread("stu-a", ds.id, title="支线一", anchor_message_id=None, client_request_id="t1")
    store.add_user_message(t1, "支线一问题", "t1-msg")
    t2 = store.create_thread("stu-a", ds.id, title="支线二", anchor_message_id=None, client_request_id="t2")
    store.resolve_thread(t2, "stu-a", "支线二", "搞定了", [])

    # Tasks for stu-a: 1 overdue (scheduled yesterday), 1 overdue (no schedule, deadline yesterday),
    # 1 open future, 1 done (not counted). Plus 1 open task for stu-b.
    agenda_store.ensure(store)
    kp = create_knowledge_point(store, "stu-a", ds.id, "循环队列")
    add_memory(
        store, "stu-a", ds.id, "循环队列", mem_id="m-a-open", status="suspected",
        quotes=[("队满队空不分", (AS_OF - timedelta(days=1)).isoformat())],
    )
    add_memory(
        store, "stu-a", ds.id, "已解决误区", mem_id="m-a-resolved", status="resolved",
        quotes=[("以前错了", (AS_OF - timedelta(days=5)).isoformat())],
    )
    other_kp = create_knowledge_point(store, "stu-b", other_ds.id, "堆排序")
    add_memory(
        store, "stu-b", other_ds.id, "堆排序", mem_id="m-b-open", status="needs_review",
        quotes=[("别人的误区", (AS_OF - timedelta(days=1)).isoformat())],
    )

    with store.connection() as db:
        agenda_store.insert(db, "stu-a", {"title": "逾期1", "subject_id": ds.id, "scheduled_date": yesterday})
        agenda_store.insert(db, "stu-a", {"title": "逾期2", "subject_id": ds.id, "deadline_date": yesterday})
        agenda_store.insert(db, "stu-a", {"title": "明日", "subject_id": ds.id, "scheduled_date": tomorrow})
        agenda_store.insert(db, "stu-a", {"title": "已完成", "subject_id": ds.id, "scheduled_date": yesterday, "status": "done"})
        # Foreign task referencing stu-a's kp id should never affect stu-a's scheduled flag.
        agenda_store.insert(db, "stu-b", {"title": "他人任务", "subject_id": other_ds.id, "knowledge_id": kp["id"]})

    overview_a = learning_overview(store, "stu-a", as_of=AS_OF)
    assert [s["id"] for s in overview_a["spaces"]] == [ds.id]
    space = overview_a["spaces"][0]
    assert space["open_threads"] == 1
    assert space["open_tasks"] == 3
    assert space["overdue_tasks"] == 2
    assert space["open_misconceptions"] == 1
    assert space["points"]["total"] == 2  # 循环队列 + 已解决误区

    assert [c["id"] for c in overview_a["candidates"]] == [f"kp:{kp['id']}"]
    assert overview_a["candidates"][0]["scheduled"] is False
    assert find_candidates(store, "stu-a", [f"kp:{other_kp['id']}", "mem:m-b-open"], as_of=AS_OF) == {}


def test_merge_misconceptions_and_quiz_into_kp_with_evidence_limits(tmp_path):
    store = make_store(tmp_path)
    ds = store.create_subject("stu-a", "数据结构", "", "")
    t1 = (AS_OF - timedelta(days=5)).isoformat()
    t2 = (AS_OF - timedelta(days=4)).isoformat()
    t3 = (AS_OF - timedelta(days=3)).isoformat()
    t4 = (AS_OF - timedelta(days=2)).isoformat()
    t5 = (AS_OF - timedelta(days=1)).isoformat()

    long_quote = "原话内容" * 40  # 160 chars -> must be clipped to 120
    m1 = add_memory(
        store, "stu-a", ds.id, "循环队列判满", mem_id="m-q1", status="suspected",
        quotes=[(long_quote, t1), ("队空和队满都是 front==rear", t3)],
        conversation_id=ds.main_conversation_id,
    )
    m2 = add_memory(
        store, "stu-a", ds.id, "循环队列判满", mem_id="m-q2", status="needs_review",
        quotes=[("取模公式忘了", t4)],
        conversation_id=ds.main_conversation_id,
    )
    add_quiz_attempt(store, "stu-a", ds, "循环队列判满", correct=False, created_at=t2, suffix="merge-wrong-1")
    add_quiz_attempt(store, "stu-a", ds, "循环队列判满", correct=False, created_at=t5, suffix="merge-wrong-2")

    # Link both misconceptions explicitly to the same knowledge point.
    points = subject_knowledge_mastery(store, "stu-a", ds.id, as_of=AS_OF)
    assert len(points) == 1
    kp_id = points[0]["id"]
    with store.connection() as db:
        db.executemany(
            "INSERT OR REPLACE INTO knowledge_memory_links(memory_id, knowledge_id) VALUES (?, ?)",
            [(m1, kp_id), (m2, kp_id)],
        )

    overview = learning_overview(store, "stu-a", as_of=AS_OF)
    assert len(overview["candidates"]) == 1
    cand = overview["candidates"][0]
    assert cand["id"] == f"kp:{kp_id}"
    assert cand["subject_id"] == ds.id
    assert cand["subject_name"] == "数据结构"
    assert cand["topic"] == "循环队列判满"
    assert cand["knowledge_id"] == kp_id
    assert cand["memory_id"] is None
    assert cand["mastery_level"] == "unmastered"
    assert cand["reasons"] == ["quiz_wrong", "repeated_misconception", "low_mastery"]
    assert cand["minutes"] == 20
    assert cand["scheduled"] is False

    # Max 3 evidence items, newest first (t5 quiz, t4 quote, t3 quote).
    ev = cand["evidence"]
    assert len(ev) == 3
    assert [item["created_at"] for item in ev] == [t5, t4, t3]
    assert ev[0]["kind"] == "quiz"
    assert "循环队列判满" in ev[0]["text"]
    assert ev[1]["kind"] == "quote"
    assert ev[1]["text"] == "取模公式忘了"
    assert ev[2]["kind"] == "quote"
    assert all(len(item["text"]) <= 120 for item in ev)


def test_evidence_text_truncation_and_repeated_misconception_dedup(tmp_path):
    store = make_store(tmp_path)
    ds = store.create_subject("stu-a", "算法", "", "")
    t1 = (AS_OF - timedelta(days=2)).isoformat()
    t2 = (AS_OF - timedelta(days=1)).isoformat()

    long_quote = "超" * 150
    msg_a = store.add_user_message(ds.main_conversation_id, "同回合", "same-turn-req")
    # Two memories derived from the exact same message_id count as ONE supporting evidence.
    m1 = add_memory(
        store, "stu-a", ds.id, "贪心证明", mem_id="m-dedup-1", status="suspected",
        quotes=[(long_quote, t1)], conversation_id=ds.main_conversation_id, message_ids=[msg_a],
    )
    m2 = add_memory(
        store, "stu-a", ds.id, "贪心证明", mem_id="m-dedup-2", status="suspected",
        quotes=[("同一回合的另一条", t1)], conversation_id=ds.main_conversation_id, message_ids=[msg_a],
    )
    points = subject_knowledge_mastery(store, "stu-a", ds.id, as_of=AS_OF)
    kp_id = points[0]["id"]
    with store.connection() as db:
        db.executemany(
            "INSERT OR REPLACE INTO knowledge_memory_links(memory_id, knowledge_id) VALUES (?, ?)",
            [(m1, kp_id), (m2, kp_id)],
        )

    cand = learning_overview(store, "stu-a", as_of=AS_OF)["candidates"][0]
    assert "misconception" in cand["reasons"]
    assert "repeated_misconception" not in cand["reasons"]
    assert any(len(e["text"]) == 120 for e in cand["evidence"])

    # Adding a second distinct message_id turns it into repeated_misconception.
    msg_b = store.add_user_message(ds.main_conversation_id, "第二回合", "second-turn-req")
    with store.connection() as db:
        db.execute(
            """
            INSERT INTO learner_memory_evidence
            (memory_id, conversation_id, message_id, quote, reason, signal, source, created_at)
            VALUES (?, ?, ?, '再次误解', '依据', 'supports', 'message_quote', ?)
            """,
            (m1, ds.main_conversation_id, msg_b, t2),
        )
    cand2 = learning_overview(store, "stu-a", as_of=AS_OF)["candidates"][0]
    assert "repeated_misconception" in cand2["reasons"]
    assert "misconception" not in cand2["reasons"]


def test_unlinked_misconception_and_global_misconception(tmp_path):
    store = make_store(tmp_path)
    t1 = (AS_OF - timedelta(days=3)).isoformat()
    t2 = (AS_OF - timedelta(days=1)).isoformat()

    # Global misconception (no space).
    global_mem = add_memory(
        store, "stu-a", None, "单位换算总忘", mem_id="m-global", status="needs_review",
        quotes=[("1km=100m", t1), ("1h=600s", t2)],
    )
    # Resolved global misconception must be excluded.
    add_memory(
        store, "stu-a", None, "旧误区", mem_id="m-global-done", status="resolved",
        quotes=[("已改正", t1)],
    )
    # Space-scoped misconception with empty topic cannot link to a knowledge point.
    ds = store.create_subject("stu-a", "物理", "", "", deadline=(TODAY + timedelta(days=2)).isoformat())
    unlinked_space_mem = add_memory(
        store, "stu-a", ds.id, "   ", mem_id="m-space-unlinked", status="suspected",
        quotes=[("受力漏了摩擦力", t2)],
    )

    overview = learning_overview(store, "stu-a", as_of=AS_OF)
    by_id = {c["id"]: c for c in overview["candidates"]}
    assert set(by_id) == {f"mem:{global_mem}", f"mem:{unlinked_space_mem}"}

    g = by_id[f"mem:{global_mem}"]
    assert g["subject_id"] is None
    assert g["subject_name"] is None
    assert g["knowledge_id"] is None
    assert g["memory_id"] == global_mem
    assert g["mastery_level"] is None
    assert g["reasons"] == ["repeated_misconception"]
    assert g["minutes"] == 20
    assert [e["text"] for e in g["evidence"]] == ["1h=600s", "1km=100m"]

    u = by_id[f"mem:{unlinked_space_mem}"]
    assert u["subject_id"] == ds.id
    assert u["subject_name"] == "物理"
    assert u["knowledge_id"] is None
    assert u["memory_id"] == unlinked_space_mem
    assert u["mastery_level"] is None
    assert u["reasons"] == ["misconception", "deadline_soon"]


def test_exclusions_deadline_soon_and_quiz_recovery(tmp_path):
    store = make_store(tmp_path)
    soon = (TODAY + timedelta(days=7)).isoformat()
    ds = store.create_subject("stu-a", "操作系统", "", "", deadline=soon)

    # 1. insufficient_evidence outline point with deadline_soon -> NOT a candidate.
    create_knowledge_point(store, "stu-a", ds.id, "死锁检测")

    # 2. mastered point (4 right quizzes) -> NOT a candidate.
    for i in range(4):
        add_quiz_attempt(
            store, "stu-a", ds, "进程状态", correct=True,
            created_at=(AS_OF - timedelta(days=4 - i)).isoformat(), suffix=f"mastered-{i}",
        )

    # 3. resolved misconception only -> NOT a candidate.
    add_memory(
        store, "stu-a", ds.id, "虚拟内存", mem_id="m-vm-done", status="resolved",
        quotes=[("曾经不懂", (AS_OF - timedelta(days=4)).isoformat())],
    )

    assert learning_overview(store, "stu-a", as_of=AS_OF)["candidates"] == []

    # 4. Quiz wrong once (insufficient_evidence) -> IS a candidate with quiz_wrong + deadline_soon.
    add_quiz_attempt(
        store, "stu-a", ds, "页面置换", correct=False,
        created_at=(AS_OF - timedelta(days=2)).isoformat(), suffix="pr-wrong",
    )
    # 5. Quiz wrong then right -> no longer quiz_wrong!
    add_quiz_attempt(
        store, "stu-a", ds, "信号量", correct=False,
        created_at=(AS_OF - timedelta(days=3)).isoformat(), suffix="sem-wrong",
    )
    add_quiz_attempt(
        store, "stu-a", ds, "信号量", correct=True,
        created_at=(AS_OF - timedelta(days=1)).isoformat(), suffix="sem-right",
    )
    # 6. Mastered point whose LATEST quiz is wrong -> IS a candidate with quiz_wrong.
    add_quiz_attempt(
        store, "stu-a", ds, "进程状态", correct=False,
        created_at=(AS_OF - timedelta(hours=2)).isoformat(), suffix="proc-regress",
    )

    # 7. Beyond 7 days deadline does NOT get deadline_soon.
    far_space = store.create_subject("stu-a", "网络", "", "", deadline=(TODAY + timedelta(days=8)).isoformat())
    add_quiz_attempt(
        store, "stu-a", far_space, "TCP 握手", correct=False,
        created_at=(AS_OF - timedelta(days=1)).isoformat(), suffix="tcp-wrong",
    )

    overview = learning_overview(store, "stu-a", as_of=AS_OF)
    by_topic = {c["topic"]: c for c in overview["candidates"]}

    assert "死锁检测" not in by_topic
    assert "虚拟内存" not in by_topic
    assert "quiz_wrong" in by_topic["页面置换"]["reasons"]
    assert "deadline_soon" in by_topic["页面置换"]["reasons"]
    assert "quiz_wrong" not in by_topic["信号量"]["reasons"]
    assert "low_mastery" in by_topic["信号量"]["reasons"]
    assert by_topic["进程状态"]["mastery_level"] == "mastered"
    assert by_topic["进程状态"]["reasons"] == ["quiz_wrong", "deadline_soon"]
    assert "deadline_soon" not in by_topic["TCP 握手"]["reasons"]
    assert by_topic["TCP 握手"]["reasons"] == ["quiz_wrong"]


def test_scheduled_flag_and_priority_sorting_and_cap(tmp_path):
    store = make_store(tmp_path)
    soon = (TODAY + timedelta(days=2)).isoformat()
    later = (TODAY + timedelta(days=5)).isoformat()
    s_soon = store.create_subject("stu-a", "紧急空间", "", "", deadline=soon)
    s_later = store.create_subject("stu-a", "稍后空间", "", "", deadline=later)

    agenda_store.ensure(store)
    t_old = (AS_OF - timedelta(days=2)).isoformat()
    t_new = (AS_OF - timedelta(days=1)).isoformat()

    # Candidate A: repeated misconception + deadline_soon (unscheduled) -> top.
    m_a = add_memory(
        store, "stu-a", s_soon.id, "关键主题A", mem_id="m-a", status="needs_review",
        quotes=[("错1", t_old), ("错2", t_new)],
    )
    # Candidate B: single misconception + later deadline (unscheduled).
    add_memory(
        store, "stu-a", s_later.id, "次要主题B", mem_id="m-b", status="suspected",
        quotes=[("错1", t_new)],
    )
    # Candidate C: repeated misconception + deadline_soon, but already scheduled -> after unscheduled.
    m_c = add_memory(
        store, "stu-a", s_soon.id, "已安排C", mem_id="m-c", status="needs_review",
        quotes=[("错1", t_old), ("错2", t_new)],
    )
    # Standalone global memory scheduled by memory_id.
    m_g = add_memory(
        store, "stu-a", None, "已安排全局", mem_id="m-g-sched", status="suspected",
        quotes=[("错1", t_new)],
    )
    # Standalone global memory with done task -> still unscheduled.
    m_g_done = add_memory(
        store, "stu-a", None, "旧任务已完成", mem_id="m-g-done", status="suspected",
        quotes=[("错1", t_new)],
    )

    points_soon = {p["name"]: p for p in subject_knowledge_mastery(store, "stu-a", s_soon.id, as_of=AS_OF)}
    with store.connection() as db:
        agenda_store.insert(db, "stu-a", {
            "title": "复习C", "subject_id": s_soon.id, "knowledge_id": points_soon["已安排C"]["id"], "status": "open",
        })
        agenda_store.insert(db, "stu-a", {"title": "复习G", "memory_id": m_g, "status": "open"})
        agenda_store.insert(db, "stu-a", {"title": "复习G完成", "memory_id": m_g_done, "status": "done"})

    first = learning_overview(store, "stu-a", as_of=AS_OF)
    second = learning_overview(store, "stu-a", as_of=AS_OF)
    assert first == second  # deterministic order

    topics = [c["topic"] for c in first["candidates"]]
    assert topics.index("关键主题A") < topics.index("次要主题B")
    assert topics.index("次要主题B") < topics.index("已安排C")
    by_topic = {c["topic"]: c for c in first["candidates"]}
    assert by_topic["关键主题A"]["scheduled"] is False
    assert by_topic["已安排C"]["scheduled"] is True
    assert by_topic["已安排全局"]["scheduled"] is True
    assert by_topic["旧任务已完成"]["scheduled"] is False

    # Cap at 20 candidates while find_candidates still finds valid ones beyond the cap.
    all_mem_ids = []
    for i in range(25):
        mid = add_memory(
            store, "stu-a", None, f"候选-{i:02d}", mem_id=f"m-cap-{i:02d}", status="suspected",
            quotes=[(f"原话-{i}", t_old)],
        )
        all_mem_ids.append(f"mem:{mid}")

    capped = learning_overview(store, "stu-a", as_of=AS_OF)["candidates"]
    assert len(capped) == MAX_CANDIDATES
    # find_candidates matches overview entries identically.
    sample_ids = [c["id"] for c in capped[:3]]
    found = find_candidates(store, "stu-a", sample_ids, as_of=AS_OF)
    assert found == {c["id"]: c for c in capped[:3]}
    # Even a valid candidate pushed outside the top-20 cap is still returned by find_candidates.
    overflow = [cid for cid in all_mem_ids if cid not in {c["id"] for c in capped}]
    assert overflow
    assert set(find_candidates(store, "stu-a", [overflow[0], "kp:missing", "mem:missing"], as_of=AS_OF)) == {overflow[0]}
    assert find_candidates(store, "stu-a", [], as_of=AS_OF) == {}


def test_as_of_filters_future_evidence_and_naive_clock(tmp_path):
    store = make_store(tmp_path)
    ds = store.create_subject("stu-a", "概率论", "", "")
    past = (AS_OF - timedelta(days=2)).isoformat()
    future = (AS_OF + timedelta(days=2)).isoformat()

    add_quiz_attempt(store, "stu-a", ds, "贝叶斯公式", correct=False, created_at=past, suffix="bayes-past")
    # Future correct attempt must not hide the past wrong attempt as of AS_OF.
    add_quiz_attempt(store, "stu-a", ds, "贝叶斯公式", correct=True, created_at=future, suffix="bayes-future")
    # Future misconception must not appear as of AS_OF.
    future_mem = add_memory(
        store, "stu-a", None, "未来误区", mem_id="m-future", status="suspected",
        quotes=[("将来才会说的", future)],
    )
    overview = learning_overview(store, "stu-a", as_of=AS_OF)
    by_topic = {c["topic"]: c for c in overview["candidates"]}
    assert "quiz_wrong" in by_topic["贝叶斯公式"]["reasons"]
    # Naive as_of works without TypeError.
    naive = AS_OF.astimezone(timezone.utc).replace(tzinfo=None)
    assert learning_overview(store, "stu-a", as_of=naive)["candidates"] == overview["candidates"]
    assert "未来误区" not in by_topic
    assert find_candidates(store, "stu-a", [f"mem:{future_mem}"], as_of=AS_OF) == {}


def test_evidence_survives_a_deleted_or_moved_conversation(tmp_path):
    store = make_store(tmp_path)
    space = store.create_subject("stu-a", "数据结构", "", "")
    days = [(AS_OF - timedelta(days=n)).isoformat() for n in (3, 1)]
    gone = store.create_conversation("stu-a", title="会被删掉", problem=None, client_request_id="gone-0001")
    elsewhere = store.create_conversation("stu-a", title="不在空间里", problem=None, client_request_id="else-0001")
    add_memory(store, "stu-a", None, "递归边界", mem_id="m-gone", conversation_id=gone, message_ids=["a", "b"],
               quotes=[("不用写终止条件", days[0]), ("参数会自己变小", days[1])])
    add_memory(store, "stu-a", space.id, "队列判满", mem_id="m-moved", conversation_id=elsewhere,
               quotes=[("front==rear 就是满", days[1])])
    assert store.delete_conversation(gone, "stu-a")

    by_topic = {c["topic"]: c for c in learning_overview(store, "stu-a", as_of=AS_OF)["candidates"]}
    assert by_topic["递归边界"]["reasons"] == ["repeated_misconception"]
    assert [e["text"] for e in by_topic["递归边界"]["evidence"]] == ["参数会自己变小", "不用写终止条件"]
    assert [e["text"] for e in by_topic["队列判满"]["evidence"]] == ["front==rear 就是满"]


def test_no_candidate_without_evidence(tmp_path):
    store = make_store(tmp_path)
    space = store.create_subject("stu-a", "数据结构", "", "")
    add_memory(store, "stu-a", None, "没有依据的误区", mem_id="m-bare")
    add_memory(store, "stu-a", space.id, "空间里没有依据", mem_id="m-bare-2")
    ts = (AS_OF - timedelta(days=1)).isoformat()
    add_memory(store, "stu-a", space.id, "栈的应用", mem_id="m-unsure", kind="mastery", status="uncertain",
               quotes=[("大概会了吧", ts), ("应该没问题", ts)], message_ids=["a", "b"])
    candidates = learning_overview(store, "stu-a", as_of=AS_OF)["candidates"]
    assert all(c["evidence"] for c in candidates)
    assert "没有依据的误区" not in {c["topic"] for c in candidates}
    assert "空间里没有依据" not in {c["topic"] for c in candidates}
    unsure = next(c for c in candidates if c["topic"] == "栈的应用")
    assert unsure["reasons"] == ["low_mastery"] and unsure["evidence"][0]["text"] in {"大概会了吧", "应该没问题"}


def test_overdue_follows_the_agenda_page_and_prefers_the_planned_day(tmp_path):
    store = make_store(tmp_path)
    space = store.create_subject("stu-a", "数据结构", "", "")
    agenda_store.ensure(store)
    with store.connection() as db:
        agenda_store.insert(db, "stu-a", {"title": "改期过", "subject_id": space.id,
                                          "scheduled_date": (TODAY + timedelta(days=2)).isoformat(),
                                          "deadline_date": (TODAY - timedelta(days=1)).isoformat()})
    assert learning_overview(store, "stu-a", as_of=AS_OF)["spaces"][0]["overdue_tasks"] == 0


def test_query_count_does_not_scale_with_candidate_count(tmp_path, monkeypatch):
    store = make_store(tmp_path)
    ds = store.create_subject("stu-a", "线性代数", "", "")
    agenda_store.ensure(store)
    ts = (AS_OF - timedelta(days=1)).isoformat()

    for i in range(2):
        add_memory(store, "stu-a", ds.id, f"主题-{i:02d}", mem_id=f"m-q-{i:02d}", quotes=[(f"错-{i}", ts)])

    def count_queries() -> int:
        queries = []
        original = store.connection

        @contextmanager
        def traced():
            with original() as db:
                db.set_trace_callback(lambda sql: queries.append(sql) if sql.lstrip().upper().startswith("SELECT") else None)
                yield db

        with monkeypatch.context() as ctx:
            ctx.setattr(store, "connection", traced)
            learning_overview(store, "stu-a", as_of=AS_OF)
        return len(queries)

    # Warm link draining so both runs measure steady-state read cost.
    learning_overview(store, "stu-a", as_of=AS_OF)
    small = count_queries()

    for i in range(2, 20):
        add_memory(store, "stu-a", ds.id, f"主题-{i:02d}", mem_id=f"m-q-{i:02d}", quotes=[(f"错-{i}", ts)])
    learning_overview(store, "stu-a", as_of=AS_OF)
    large = count_queries()

    assert large == small
