"""The scratch databases' admin connection (no database: `connect` is replaced)."""

import pytest

from anemos.db import scratch
from anemos.db.connection import STATEMENT_TIMEOUT_MS

pytestmark = pytest.mark.unit


class Opened(Exception):
    """Raised by the stand-in connect once it has seen its arguments."""


def test_creating_a_test_database_may_take_longer_than_an_app_statement(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """CREATE DATABASE took 4-15 s on a slow Docker disk and the app's 30 s limit cut
    it off (NOTES 2026-12-12): the admin connection waits 120 s, the app keeps 30 s."""
    seen: dict[str, object] = {}

    def recording(*_: object, **kwargs: object) -> None:
        seen.update(kwargs)
        raise Opened

    monkeypatch.setattr(scratch, "connect", recording)
    with pytest.raises(Opened):
        scratch.recreate_database("anemos_x_test")
    assert seen["statement_timeout_ms"] == 120_000
    assert STATEMENT_TIMEOUT_MS == 30_000
