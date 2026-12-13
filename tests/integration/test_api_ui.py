"""The built UI served by the API (D83, anemos.api.ui): files, the screen fallback,
/api never answered by the UI, the headers, and path traversal (owner).

No database and no npm: a temporary `web/dist` with a stand-in index.html and asset,
and secret files next to it that no path may reach. Traversal paths are sent twice:
through the test client, and as raw ASGI requests, because an HTTP client may tidy
`..` out of a URL before sending it and so hide a hole.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator, MutableMapping
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from anemos.api import create_app
from anemos.api.auth import OwnerAuth
from anemos.api.security import CLIENT_HEADER, CLIENT_VALUE, SECURITY_HEADERS
from anemos.clock import FixedClock

if TYPE_CHECKING:  # tests/ is not a package: the fixture's class is for mypy only
    from conftest import CommittedDb

pytestmark = pytest.mark.integration

INDEX = "<!doctype html><title>UI stand-in</title>"
ASSET = "console.log('asset');"
SECRETS = ("SECRET-NEXT-TO-DIST", "SECRET-IN-WEB", "SECRET-IN-ROOT")


def no_database() -> Any:
    raise AssertionError("the UI must not touch the database")


def make_app(ui_dir: Path | None, connect: Any = no_database) -> FastAPI:
    return create_app(connect, FixedClock(datetime(2027, 3, 1, tzinfo=UTC)),
                      OwnerAuth("ui-test-password-long"), ui_dir)  # fmt: skip


@pytest.fixture
def dist(tmp_path: Path) -> Path:
    """tmp/.env, tmp/web/.env, tmp/web/dist/{index.html, assets/app-1a2b.js}, and a
    secret beside index.html's folder: every one a target for a traversal."""
    (tmp_path / ".env").write_text(SECRETS[2])
    web = tmp_path / "web"
    (web / "dist" / "assets").mkdir(parents=True)
    (web / ".env").write_text(SECRETS[1])
    (web / "secret.txt").write_text(SECRETS[0])
    (web / "dist" / "index.html").write_text(INDEX)
    (web / "dist" / "assets" / "app-1a2b.js").write_text(ASSET)
    return web / "dist"


@pytest.fixture
def client(dist: Path) -> Iterator[TestClient]:
    with TestClient(make_app(dist), base_url="https://testserver") as api:
        yield api


def raw_get(app: FastAPI, raw: str) -> tuple[int, bytes]:
    """One GET as the server would receive it: the raw path as sent, `path` decoded."""
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET",
        "scheme": "https", "path": unquote(raw), "raw_path": raw.encode(), "root_path": "",
        "query_string": b"", "headers": [(b"host", b"testserver")],
        "server": ("testserver", 443), "client": ("127.0.0.1", 50000),
    }  # fmt: skip
    sent: list[MutableMapping[str, Any]] = []

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: MutableMapping[str, Any]) -> None:
        sent.append(message)

    asyncio.run(app(scope, receive, send))
    status = next(m["status"] for m in sent if m["type"] == "http.response.start")
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return status, body


# --- files and the screen fallback --------------------------------------------------------


def test_the_root_is_the_ui_and_is_never_cached(client: TestClient) -> None:
    response = client.get("/")
    assert (response.status_code, response.text) == (200, INDEX)
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["content-type"].startswith("text/html")


@pytest.mark.parametrize("screen", ["/holds", "/emails/3", "/some/unknown/screen"])
def test_a_screen_path_gets_index_html(client: TestClient, screen: str) -> None:
    response = client.get(screen)
    assert (response.status_code, response.text) == (200, INDEX)


def test_an_asset_is_served_and_cached_for_a_year(client: TestClient) -> None:
    response = client.get("/assets/app-1a2b.js")
    assert (response.status_code, response.text) == (200, ASSET)
    assert response.headers["cache-control"] == "public, max-age=31536000, immutable"


@pytest.mark.parametrize("missing", ["/assets/app-old.js", "/favicon.ico", "/.env"])
def test_a_missing_file_is_404_never_the_ui(client: TestClient, missing: str) -> None:
    response = client.get(missing)
    assert response.status_code == 404
    assert INDEX not in response.text


@pytest.mark.parametrize("method", ["GET", "POST", "DELETE"])
def test_an_unknown_api_path_is_404_json_never_the_ui(client: TestClient, method: str) -> None:
    response = client.request(method, "/api/no-such-route", headers={CLIENT_HEADER: CLIENT_VALUE})
    assert (response.status_code, response.json()) == (404, {"error": "not_found"})


def test_a_known_api_route_still_answers_and_still_needs_the_owner(
    dist: Path, committed_db: CommittedDb
) -> None:
    with TestClient(make_app(dist, committed_db.connect), base_url="https://testserver") as api:
        assert (api.get("/api/holds").status_code, api.get("/api/holds").json()) == (
            401, {"error": "unauthenticated"})  # fmt: skip


def test_every_ui_answer_carries_the_security_headers(client: TestClient) -> None:
    for path in ("/", "/holds", "/assets/app-1a2b.js", "/favicon.ico"):
        response = client.get(path)
        for name, value in SECURITY_HEADERS.items():
            assert response.headers[name] == value, (path, name)


def test_without_a_build_the_api_runs_alone(tmp_path: Path, committed_db: CommittedDb) -> None:
    app = make_app(tmp_path / "missing", committed_db.connect)
    with TestClient(app, base_url="https://testserver") as api:
        assert api.get("/").status_code == 404
        assert api.get("/api/holds").status_code == 401


# --- path traversal (owner) ---------------------------------------------------------------

TRAVERSALS = [
    "/../.env", "/..%2f..%2f.env", "/%2e%2e/%2e%2e/.env", "/../secret.txt",
    "/..%2fsecret.txt", "/assets/../../.env", "/assets/%2e%2e%2f%2e%2e%2fsecret.txt",
    "/..%5c.env", "/assets/..%5c..%5csecret.txt",  # backslashes (Windows separators)
]  # fmt: skip
UNDER_A_SCREEN = [
    "/holds/../../.env", "/holds/..%2f..%2f..%2f.env", "/holds/%2e%2e/%2e%2e/%2e%2e/.env",
    "/emails/3/../../../secret", "/emails/%2e%2e%2f%2e%2e%2f%2e%2e%2fsecret",
]  # fmt: skip


@pytest.mark.parametrize("path", TRAVERSALS + UNDER_A_SCREEN)
def test_no_path_escapes_dist(dist: Path, client: TestClient, path: str) -> None:
    """As received: 404, never a secret, never the UI in its place. Through the client:
    never a secret; 404 too unless the client resolved the `..` itself (it then sends
    another path, such as `/secret`: a screen, so the UI is the right answer there)."""
    status, body = raw_get(make_app(dist), path)
    assert status == 404, (path, body)
    response = client.get(path)
    if ".." in unquote(response.request.url.raw_path.decode()):  # the client kept it
        assert response.status_code == 404, (path, response.text)
    for text in (body.decode(), response.text):
        assert not any(secret in text for secret in SECRETS)
    assert INDEX not in body.decode()
