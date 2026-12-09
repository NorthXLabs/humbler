"""Local HTTP entry point and durable run history for agent-assurance."""

import argparse
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import sqlite3
import time
from uuid import uuid4

from runner import scan, scope_summary, timestamp


class QueueFull(Exception):
    pass


class RequestConflict(Exception):
    pass


class RunStore:
    def __init__(self, path, project_id, checkout_id):
        self.path = path
        self.project_id = project_id
        self.checkout_id = checkout_id
        with closing(self.connect()) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("BEGIN IMMEDIATE")
            db.execute("""
                CREATE TABLE IF NOT EXISTS runs (
                    sequence INTEGER PRIMARY KEY,
                    run_id TEXT NOT NULL UNIQUE,
                    project_id TEXT NOT NULL,
                    checkout_id TEXT NOT NULL,
                    session_id TEXT,
                    request_key TEXT,
                    include_json TEXT NOT NULL DEFAULT '[]',
                    status TEXT NOT NULL,
                    queued_at TEXT NOT NULL,
                    started_at TEXT,
                    finished_at TEXT,
                    reason TEXT,
                    report_json TEXT,
                    UNIQUE (project_id, checkout_id, request_key)
                )
            """)

            columns = {row["name"] for row in db.execute("PRAGMA table_info(runs)")}
            if "include_json" not in columns:
                db.execute("ALTER TABLE runs ADD COLUMN include_json TEXT NOT NULL DEFAULT '[]'")

    def recover(self):
        with closing(self.connect()) as db, db:
            db.execute("""
                UPDATE runs SET status = 'interrupted', finished_at = ?,
                    reason = 'The service stopped during the scan.'
                WHERE status = 'running' AND project_id = ? AND checkout_id = ?
            """, (timestamp(), *self.scope))

    @property
    def scope(self):
        return (self.project_id, self.checkout_id)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA synchronous=FULL")
        return db

    @staticmethod
    def public(row, include_report=False):
        data = dict(row)
        del data["sequence"], data["request_key"]
        data["scope"] = scope_summary(json.loads(data.pop("include_json")))
        if include_report:
            raw = data.pop("report_json")
            data["report"] = json.loads(raw) if raw is not None else None
        return data

    def enqueue(self, session_id, request_key, includes):
        include_json = json.dumps(includes, separators=(",", ":"))
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if request_key is not None:
                existing = db.execute("""
                    SELECT * FROM runs WHERE project_id = ? AND checkout_id = ? AND request_key = ?
                """, (*self.scope, request_key)).fetchone()
                if existing:
                    if existing["session_id"] != session_id or existing["include_json"] != include_json:
                        raise RequestConflict
                    return self.public(existing, include_report=True), False
            count = db.execute("""
                SELECT COUNT(*) FROM runs
                WHERE project_id = ? AND checkout_id = ? AND status = 'queued'
            """, self.scope).fetchone()[0]
            if count >= 16:
                raise QueueFull
            run_id = str(uuid4())
            row = db.execute("""
                INSERT INTO runs (run_id, project_id, checkout_id, session_id, request_key, include_json, status, queued_at)
                VALUES (?, ?, ?, ?, ?, ?, 'queued', ?) RETURNING *
            """, (run_id, *self.scope, session_id, request_key, include_json, timestamp())).fetchone()
            return self.public(row, include_report=True), True

    def claim(self):
        with closing(self.connect()) as db, db:
            row = db.execute("""
                UPDATE runs SET status = 'running', started_at = ?
                WHERE sequence = (
                    SELECT sequence FROM runs WHERE project_id = ? AND checkout_id = ?
                        AND status = 'queued' ORDER BY sequence LIMIT 1
                )
                RETURNING *
            """, (timestamp(), *self.scope)).fetchone()
            return self.public(row, include_report=True) if row else None

    def finish(self, run_id, report):
        with closing(self.connect()) as db, db:
            db.execute("""
                UPDATE runs SET status = ?, finished_at = ?, reason = ?, report_json = ?
                WHERE run_id = ? AND status = 'running'
            """, (report["status"], report["finished_at"], report.get("reason"),
                  json.dumps(report, separators=(",", ":")), run_id))

    def get(self, run_id):
        with closing(self.connect()) as db:
            row = db.execute("""
                SELECT * FROM runs WHERE project_id = ? AND checkout_id = ? AND run_id = ?
            """, (*self.scope, run_id)).fetchone()
            return self.public(row, include_report=True) if row else None

    def recent(self):
        with closing(self.connect()) as db:
            rows = db.execute("""
                SELECT sequence, run_id, project_id, checkout_id, session_id, request_key, include_json,
                       status, queued_at, started_at, finished_at, reason,
                       CASE WHEN report_json IS NULL THEN NULL ELSE (
                           SELECT COALESCE(SUM(json_array_length(value, '$.findings')), 0)
                           FROM json_each(runs.report_json, '$.checks')
                       ) END AS finding_count
                FROM runs WHERE project_id = ? AND checkout_id = ?
                ORDER BY sequence DESC LIMIT 50
            """, self.scope)
            return [self.public(row) for row in rows]


def worker(store, workspace, policy):
    while True:
        run = store.claim()
        if run is None:
            time.sleep(0.25)
            continue
        try:
            report, _ = scan(
                workspace, policy, "local", run_id=run["run_id"], includes=run["scope"]["include"]
            )
        except Exception:
            report = {
                "schema_version": 1, "run_id": run["run_id"], "status": "incomplete",
                "environment": "local", "started_at": run["started_at"], "finished_at": timestamp(),
                "reason": "The scan worker could not complete this run.", "checks": [], "scope": run["scope"],
            }
        store.finish(run["run_id"], report)


def label(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", value):
        raise ValueError("IDs must be 1 to 128 characters using letters, digits, dots, dashes, colons or underscores.")
    return value


def include_paths(value):
    if not isinstance(value, list) or len(value) > 32:
        raise ValueError("Include must be a list of at most 32 workspace-relative paths.")
    for path in value:
        if (not isinstance(path, str) or not path or len(path) > 512 or "\\" in path
                or any(ord(char) < 32 for char in path)):
            raise ValueError("Include paths must be workspace-relative paths.")
        parsed = PurePosixPath(path)
        if parsed.is_absolute() or not parsed.parts or any(part.startswith(".") for part in parsed.parts):
            raise ValueError("Include paths must be inside the workspace and visible.")
    return sorted({PurePosixPath(path).as_posix() for path in value})


APP_ROOT = Path(__file__).parent
ASSETS = {
    "/": ("dashboard/index.html", "text/html; charset=utf-8"),
    "/assets/dashboard.css": ("dashboard/dashboard.css", "text/css; charset=utf-8"),
    "/assets/dashboard.js": ("dashboard/dashboard.js", "text/javascript; charset=utf-8"),
    "/assets/northx.svg": ("dashboard/northx.svg", "image/svg+xml"),
    "/assets/humbler-header.png": ("assets/humbler-header.png", "image/png"),
}


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def log_message(self, *_):
        pass

    def reply(self, status, payload, headers=None):
        encoded = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(encoded)

    def authorized(self):
        expected = f"Bearer {self.server.token}".encode()
        received = self.headers.get("Authorization", "").encode()
        if secrets.compare_digest(expected, received):
            return True
        self.reply(401, {"error": "A valid local scanner token is required."})
        return False

    def serve_asset(self, name, media_type):
        data = (APP_ROOT / name).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; "
            "img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        )
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path in ASSETS:
            self.serve_asset(*ASSETS[self.path])
            return
        if not self.authorized():
            return
        if self.path == "/runs":
            store = self.server.store
            self.reply(200, {"project_id": store.project_id, "runs": store.recent()})
            return
        match = re.fullmatch(r"/runs/([a-f0-9-]{36})", self.path)
        if match:
            run = self.server.store.get(match[1])
            if run is not None:
                self.reply(200, run)
                return
        self.reply(404, {"error": "Run or route not found."})

    def do_POST(self):
        if not self.authorized():
            return
        if self.path != "/runs":
            self.reply(404, {"error": "Route not found."})
            return
        if self.headers.get_content_type() != "application/json":
            self.reply(415, {"error": "Send application/json."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4096:
                raise ValueError("Send a JSON object of 1 to 4096 bytes.")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict) or body.keys() - {"session_id", "include"}:
                raise ValueError("Accepted fields are session_id and include.")
            session_id = label(body["session_id"]) if "session_id" in body else None
            includes = include_paths(body.get("include", []))
            request_key = self.headers.get("Idempotency-Key")
            if request_key is not None:
                request_key = label(request_key)
        except (ValueError, UnicodeError, TimeoutError) as exc:
            self.reply(400, {"error": str(exc)})
            return
        try:
            run, created = self.server.store.enqueue(session_id, request_key, includes)
        except QueueFull:
            self.reply(429, {"error": "The scan queue is full."}, {"Retry-After": "5"})
            return
        except RequestConflict:
            self.reply(409, {"error": "The idempotency key was already used with a different session or scan scope."})
            return
        self.reply(202 if created else 200, run, {"Location": f"/runs/{run['run_id']}"})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["api", "worker"])
    mode = parser.parse_args().mode
    os.umask(0o077)
    store = RunStore(
        Path(os.environ.get("ASSURANCE_DATABASE", "/data/runs.sqlite")),
        label(os.environ.get("ASSURANCE_PROJECT_ID", "local-project")),
        label(os.environ.get("ASSURANCE_CHECKOUT_ID", "local-checkout")),
    )
    if mode == "worker":
        store.recover()
        workspace = Path(os.environ.get("ASSURANCE_SOURCE", "/workspace")).resolve()
        policy = os.environ.get("ASSURANCE_POLICY") or None
        print("Local scan worker ready.", flush=True)
        worker(store, workspace, policy)
        return

    token = os.environ.get("ASSURANCE_TOKEN", "")
    if len(token) < 24 or not re.fullmatch(r"[!-~]+", token):
        raise SystemExit("Set ASSURANCE_TOKEN to a random token of at least 24 printable characters.")
    with ThreadingHTTPServer(("0.0.0.0", 8080), Handler) as server:
        server.store, server.token = store, token
        print("Local scan API ready on container port 8080.", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
