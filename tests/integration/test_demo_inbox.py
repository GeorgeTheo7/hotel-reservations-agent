"""The local-inbox CLI (python -m anemos.demo_inbox) on committed_db, and the fake
mailbox built from test-email cases: one format, one loader (docs/email-format.md)."""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest

from anemos import demo_inbox
from anemos.clock import FixedClock
from anemos.db.seed import seed
from anemos.demo_inbox import SeedMissing, fill
from anemos.email_cases import demo_cases, load_cases
from anemos.gold import GoldClient
from anemos.inbox import ingest, store_email
from anemos.mailbox import FakeMailbox

if TYPE_CHECKING:  # tests/ is not a package: the fixture's class is for mypy only
    from conftest import CommittedDb, OwnerApi

pytestmark = pytest.mark.integration

AT = datetime(2027, 3, 1, 9, 0, tzinfo=UTC)
EVAL_EMAILS = Path(__file__).resolve().parents[2] / "eval" / "emails"


def test_fills_an_inbox_and_a_second_run_stores_nothing(
    committed_db: CommittedDb, owner_api: OwnerApi
) -> None:
    report = fill(committed_db.connect, FixedClock(AT))
    assert [line.split(":")[0] for line in report] == [case.id for case in demo_cases()]
    assert all("skipped" not in line for line in report)

    with owner_api(AT) as api:
        inbox = api.get("/api/emails").json()["items"]
        details = {item["subject"]: api.get(f"/api/emails/{item['id']}").json() for item in inbox}
        set_aside = api.get("/api/emails", params={"status": "set_aside"}).json()["items"]
    # Each case ends as its label names: drafted on its route (through the agent), or
    # escalated with its codes and a summary (D81).
    ended = {
        subject: d["draft"]["route"] if d["draft"] else ("escalate", d["reason_codes"])
        for subject, d in details.items()
    }
    labelled = {
        c.email.subject: c.labels.route
        if c.labels.route != "escalate"
        else ("escalate", list(c.labels.reason_codes))
        for c in demo_cases()
        if c.labels.route != "set_aside"
    }
    assert ended == labelled
    assert sorted(item["status"] for item in inbox) == ["awaiting_approval"] * 5 + ["escalated"] * 2
    assert all(d["escalation_summary"] for d in details.values() if d["status"] == "escalated")
    assert [item["subject"] for item in set_aside] == ["You have won a free cruise"]

    again = fill(committed_db.connect, FixedClock(AT))
    assert all(": already done: " in line for line in again)
    conn = committed_db.connect()
    counts = conn.execute(
        "SELECT (SELECT count(*) FROM emails), (SELECT count(*) FROM requests),"
        " (SELECT count(*) FROM drafts)"
    ).fetchone()
    assert counts == (8, 6, 5)
    # Every email went through the production run: extracted, routed in code, the five
    # requests and questions drafted by the agent, the complaint escalated by it; every
    # model call answered by the gold client (named in the audit, at no cost).
    routed, calls, gold_calls, agents = conn.execute(
        "SELECT (SELECT count(*) FROM audit_log WHERE event = 'email.routed'),"
        " (SELECT count(*) FROM audit_log WHERE event = 'llm.called'),"
        " (SELECT count(*) FROM audit_log WHERE event = 'llm.called'"
        "  AND output->>'response_model' = 'gold-labels' AND cost_micro_usd = 0),"
        " (SELECT count(DISTINCT email_id) FROM audit_log WHERE event = 'llm.called'"
        "  AND step = 'agent')"
    ).fetchone()  # type: ignore[misc]
    conn.commit()
    assert (routed, agents) == (8, 6)
    assert calls == gold_calls > 8


def test_a_fresh_demo_has_no_draft_past_72_hours(committed_db: CommittedDb) -> None:
    """The demo emails keep their pinned received_at (months before AT), but their
    drafts are made at the run's clock: the owner can act on them for 72 h (D42)."""
    fill(committed_db.connect, FixedClock(AT))
    conn = committed_db.connect()
    row = conn.execute(
        "SELECT count(*), count(*) FILTER (WHERE created_at = %s),"
        " (SELECT max(received_at) FROM emails) FROM drafts",
        (AT,),
    ).fetchone()
    conn.commit()
    assert row is not None
    drafts, made_now, latest_received = row
    assert latest_received < AT - timedelta(hours=72)  # the test means something
    assert drafts == made_now == 5


def statuses(committed_db: CommittedDb) -> dict[str, int]:
    conn = committed_db.connect()
    found = conn.execute("SELECT status, count(*) FROM emails GROUP BY status").fetchall()
    conn.commit()
    return dict(found)


FINISHED = {"awaiting_approval": 5, "escalated": 2, "set_aside": 1}


def test_emails_stored_earlier_but_never_run_are_run(committed_db: CommittedDb) -> None:
    """Stored by an earlier run that stopped before running any of them: the command
    finishes them all, as labelled; no email is left received."""
    conn = committed_db.connect()
    for case in demo_cases():
        store_email(conn, FixedClock(AT), case.incoming())
    conn.commit()
    assert statuses(committed_db) == {"received": 8}

    report = fill(committed_db.connect, FixedClock(AT))
    assert statuses(committed_db) == FINISHED
    assert all(": stored earlier, finished now: " in line for line in report)


class Stop(BaseException):
    """A killed process (Ctrl+C, a closed terminal), not an error the run catches."""


def test_a_run_stopped_midway_is_finished_by_running_the_command_again(
    committed_db: CommittedDb, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The owner's dev database (NOTES): every email stored, the first one claimed and
    extracted, then the process stopped. Running the command again resumes the first
    from its checkpoint (its extraction is not repeated) and runs the rest."""

    class StopsAfterOneCall(GoldClient):
        """Answers the first model call (the first email's extraction), then stops."""

        answered = 0

        def _one_more(self) -> None:
            StopsAfterOneCall.answered += 1
            if StopsAfterOneCall.answered > 1:
                raise Stop

        def send(self, prompt: Any, schema: Any, settings: Any) -> Any:
            self._one_more()
            return super().send(prompt, schema, settings)

        def send_turn(self, transcript: Any, tools: Any, settings: Any) -> Any:
            self._one_more()
            return super().send_turn(transcript, tools, settings)

    monkeypatch.setattr(demo_inbox, "GoldClient", StopsAfterOneCall)
    with pytest.raises(Stop):
        fill(committed_db.connect, FixedClock(AT))
    assert statuses(committed_db) == {"processing": 1, "received": 7}
    extractions = extraction_calls(committed_db)

    monkeypatch.undo()
    report = fill(committed_db.connect, FixedClock(AT))
    assert statuses(committed_db) == FINISHED
    assert "received" not in statuses(committed_db)
    assert extraction_calls(committed_db) == extractions + 7  # the first is not repeated
    assert all(": stored earlier, finished now: " in line for line in report)


def extraction_calls(committed_db: CommittedDb) -> int:
    conn = committed_db.connect()
    row = conn.execute(
        "SELECT count(*) FROM audit_log WHERE event = 'llm.called' AND step = 'extract'"
    ).fetchone()
    conn.commit()
    assert row is not None
    return int(row[0])


def test_an_incomplete_seed_stops_before_anything_is_stored(committed_db: CommittedDb) -> None:
    """The owner's dev database (NOTES): seeded before the extra-bed rates existed."""
    conn = committed_db.connect()
    conn.execute("DELETE FROM extra_bed_rates")
    conn.commit()
    try:
        with pytest.raises(SeedMissing, match=re.escape(demo_inbox.SEED_COMMAND)):
            fill(committed_db.connect, FixedClock(AT))
        assert statuses(committed_db) == {}
    finally:
        seed(conn)  # the seed tables are shared by every test
        conn.commit()


def test_the_cli_says_which_command_to_run(
    committed_db: CommittedDb, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def incomplete(*_: object) -> list[str]:
        raise SeedMissing("the hotel data is incomplete (x); run: " + demo_inbox.SEED_COMMAND)

    monkeypatch.setattr(demo_inbox, "fill", incomplete)
    monkeypatch.setattr(demo_inbox, "db_connect", committed_db.connect)
    with pytest.raises(SystemExit) as exited:
        demo_inbox.main([])
    assert exited.value.code == 1
    assert "Nothing stored" in capsys.readouterr().err


def test_a_mailbox_of_eval_cases_is_stored_once(committed_db: CommittedDb) -> None:
    """The fake mailbox delivers the eval cases as the adapter would; ingest stores
    each once, with the case's pinned received_at, and a second fetch stores nothing."""
    cases = load_cases(EVAL_EMAILS)
    mailbox = FakeMailbox.from_cases(cases)
    first = ingest(committed_db.connect, FixedClock(AT), mailbox)
    assert [r.stored for r in first] == [True] * len(cases)
    second = ingest(committed_db.connect, FixedClock(AT), mailbox)
    assert [r.stored for r in second] == [False] * len(cases)
    conn = committed_db.connect()
    stored = conn.execute(
        "SELECT message_id, received_at, status FROM emails ORDER BY message_id"
    ).fetchall()
    assert stored == sorted((c.message_id, c.email.received_at, "received") for c in cases)
