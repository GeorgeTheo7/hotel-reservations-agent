"""The built UI (`web/dist`), served from the API's own origin (D83).

One catch-all route, added after every API route, so it only answers paths no API
route took:

- under `/api`: always 404 `{"error": "not_found"}`, whatever the method; the UI never
  answers there, so a mistyped API call cannot get a page of HTML back;
- a file that exists inside `web/dist`: served, `assets/` (names carry a content hash)
  cached for a year, every other file `no-cache`, so a new build shows on reload;
- a path whose last segment has no dot (a screen: `/`, `/holds`, `/emails/3`):
  `index.html`, and the UI's router picks the screen;
- anything else (`/assets/old.js`, `/favicon.ico`, `/.env`): 404.

**Path traversal** (owner): a path with a `..` or `.` segment, a backslash, a colon or
a NUL is refused before the disk is touched, and a resolved file must still lie inside
`web/dist` (a symlink pointing out of it is refused too). FastAPI has already decoded
`%2e` and `%2f`, so `/..%2f.env` arrives here as `/../.env`.

The UI is public: the login screen is part of it. Every API route keeps its own
`require_owner` (D82).
"""

import logging
from pathlib import Path

from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse, JSONResponse

log = logging.getLogger("anemos.api.ui")

UI_DIR = Path(__file__).resolve().parents[3] / "web" / "dist"  # npm run build writes it
ASSETS_CACHE = "public, max-age=31536000, immutable"
NO_CACHE = "no-cache"
METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]


def not_found() -> JSONResponse:
    return JSONResponse({"error": "not_found"}, status_code=404)


def unsafe(parts: list[str]) -> bool:
    return any(p in (".", "..") or "\\" in p or ":" in p or "\0" in p for p in parts)


def ui_response(dist: Path, method: str, path: str) -> Response:
    """The answer for `path` (no leading slash, already decoded)."""
    parts = path.split("/")
    if parts[0] == "api":
        return not_found()
    if method not in ("GET", "HEAD"):
        return JSONResponse({"error": "method_not_allowed"}, status_code=405)
    if unsafe(parts):
        return not_found()
    try:
        candidate = (dist / path).resolve()
    except (OSError, ValueError):
        return not_found()
    if candidate.is_relative_to(dist) and candidate.is_file() and candidate != dist:
        cache = ASSETS_CACHE if parts[0] == "assets" else NO_CACHE
        return FileResponse(candidate, headers={"Cache-Control": cache})
    if "." in parts[-1]:
        return not_found()  # a file that is not there: never the UI in its place
    return FileResponse(dist / "index.html", headers={"Cache-Control": NO_CACHE})


def serve_ui(app: FastAPI, ui_dir: Path | None) -> None:
    """Add the catch-all route if `ui_dir` holds a build; otherwise the API runs alone
    and unknown paths keep FastAPI's own 404."""
    if ui_dir is None or not (ui_dir / "index.html").is_file():
        log.info("no built UI at %s: serving the API only (npm run build in web/)", ui_dir)
        return
    dist = ui_dir.resolve()
    log.info("serving the built UI from %s", dist)

    @app.api_route("/{path:path}", methods=METHODS, include_in_schema=False)
    def ui(request: Request, path: str) -> Response:
        return ui_response(dist, request.method, path)
