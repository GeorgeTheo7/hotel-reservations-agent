"""Fill a local inbox for trying the API by hand: `uv run --env-file .env python -m
anemos.demo_inbox [--at TIME] [--model gpt-6-luna]`. The emails are the demo cases in
anemos/demo_emails/ (the test-email format, docs/email-format.md); all fictional.

Each email goes through the production run (anemos.run): stored by `store_email`,
claimed, extracted, routed in code, then the agent (loop, read tools, final write), set
aside or escalated. Only the model is a stand-in by default: the gold client
(anemos.gold) answers every call from the case's labels (no key, no network, no cost;
the audit names it `gold-labels`, with a throwaway spend ledger). `--model gpt-6-luna`
sends extraction and the agent's turns to the real model instead, under the spend cap.
Running it again stores and runs nothing twice (D4), and finishes any demo email an
interrupted run left `received` or `processing` (resumed from its checkpoint, D75).

The stays are in the 2027 season (seed data, D21), so run it before they pass.
"""

import argparse
import tempfile
from collections.abc import Callable
from datetime import datetime
from pathlib import Path

import psycopg
from psycopg.rows import TupleRow

from anemos.clock import Clock, FixedClock, SystemClock
from anemos.db.connection import connect as db_connect
from anemos.email_cases import EmailCase, demo_cases
from anemos.extraction_run import process_email
from anemos.gold import GoldClient
from anemos.graph import resume_run
from anemos.inbox import store_email
from anemos.llm.adapter import LLM, ModelClient, Settings
from anemos.llm.budget import Budget, cap_from_env
from anemos.llm.openai_client import OpenAIClient
from anemos.llm.pricing import PRICES
from anemos.prompts import CURRENT_EXTRACTION
from anemos.reservations.loader import load_hotel_data
from anemos.run import agent_finish
from anemos.states import EmailStatus

type Conn = psycopg.Connection[TupleRow]

GOLD = "gold"
GOLD_MODEL = "gpt-6-luna"  # priced, for the adapter's reservation; the usage is zero


def fill(connect: Callable[[], Conn], clock: Clock, model: str = GOLD) -> list[str]:
    """Store every demo case (one committed transaction each), then finish every demo
    email that is not finished yet, whenever it was stored: a run that stopped midway
    (still `processing`) resumes from its last checkpoint without repeating finished
    model calls (D75), and every email still `received` runs, oldest first (D48's
    order). So a demo run that was interrupted (Ctrl+C, a closed terminal) is completed
    by running the command again. Returns one report line per case."""
    cases = demo_cases()
    ids: dict[str, int] = {}
    newly: set[str] = set()
    with connect() as conn:
        check_seed(conn)  # before storing anything: no email may be left half-run
        for case in cases:
            with conn.transaction():
                result = store_email(conn, clock, case.incoming())
            ids[case.id] = result.email_id
            if result.stored:
                newly.add(case.id)
        conn.commit()
        status = {
            case_id: str(row[0])
            for case_id, email_id in ids.items()
            if (row := conn.execute("SELECT status FROM emails WHERE id = %s",
                                    (email_id,)).fetchone()) is not None
        }  # fmt: skip
        conn.commit()
    by_arrival = sorted(cases, key=lambda c: (c.email.received_at, ids[c.id]))
    with tempfile.TemporaryDirectory() as scratch:
        llm = _llm(connect, clock, model, Path(scratch))
        finish = agent_finish(llm)
        for case in by_arrival:
            if status[case.id] == EmailStatus.PROCESSING:
                resume_run(connect, clock, llm, ids[case.id], finish=finish)
        for case in by_arrival:
            if status[case.id] == EmailStatus.RECEIVED:
                process_email(connect, clock, llm, ids[case.id], finish=finish)
    with connect() as conn:
        lines = [_line(conn, case, ids[case.id], case.id in newly, status[case.id])
                 for case in cases]  # fmt: skip
        conn.commit()
    return lines


SEED_COMMAND = "uv run --env-file .env python -m anemos.db.seed"


class SeedMissing(RuntimeError):
    """The hotel data in the database is incomplete (a table added since it was seeded)."""


def check_seed(conn: Conn) -> None:
    """Every run routes with the hotel data; if it does not load, nothing is stored.
    Found on the owner's dev database (NOTES): seeded in week 1, before the extra-bed
    rates existed, so every run died while routing and left its email unfinished."""
    try:
        load_hotel_data(conn)
    except ValueError as exc:
        raise SeedMissing(f"the hotel data is incomplete ({exc}); run: {SEED_COMMAND}") from exc
    finally:
        conn.rollback()


def _llm(connect: Callable[[], Conn], clock: Clock, model: str, scratch: Path) -> LLM:
    spec = CURRENT_EXTRACTION
    client: ModelClient
    if model == GOLD:
        client, budget = GoldClient(demo_cases()), Budget(clock, 10**6, scratch / "spend")
        model = GOLD_MODEL
    else:
        client, budget = OpenAIClient(), Budget(clock, cap_from_env())
    settings = Settings(model, spec.max_output_tokens, spec.reasoning_effort)
    return LLM(client, settings, budget, connect, clock)


def _line(conn: Conn, case: EmailCase, email_id: int, new: bool, before: str) -> str:
    """What happened to one case in this run: stored and run, finished now (stored
    earlier, left unfinished), or already finished before (nothing done)."""
    status, codes, draft_id, route = conn.execute(
        "SELECT e.status, e.reason_codes, d.id, d.route FROM emails e"
        " LEFT JOIN drafts d ON d.email_id = e.id WHERE e.id = %s",
        (email_id,),
    ).fetchone() or (None, None, None, None)
    if draft_id is not None:
        outcome = f"email {email_id}, draft {draft_id} ({route})"
    elif status == "escalated":
        outcome = f"email {email_id} escalated ({', '.join(codes)})"
    else:
        outcome = f"email {email_id} {status}"
    if new:
        return f"{case.id}: {outcome}"
    if before in (EmailStatus.RECEIVED, EmailStatus.PROCESSING):
        return f"{case.id}: stored earlier, finished now: {outcome}"
    return f"{case.id}: already done: {outcome}"


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="python -m anemos.demo_inbox", description=__doc__)
    parser.add_argument(
        "--at", type=datetime.fromisoformat, help="clock time, e.g. 2027-03-01T09:00+00:00"
    )
    parser.add_argument("--model", default=GOLD, choices=[GOLD, *sorted(PRICES)])
    args = parser.parse_args(argv)
    clock: Clock = SystemClock() if args.at is None else FixedClock(args.at)
    try:
        lines = fill(lambda: db_connect(), clock, args.model)
    except SeedMissing as exc:
        parser.exit(1, f"Nothing stored: {exc}\n")
    for line in lines:
        print(line)


if __name__ == "__main__":
    main()
