from contextlib import closing
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time

repo = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(dir=Path("/tmp").resolve(), prefix="assurance-http-test-") as directory:
    checkout = Path(directory) / "checkout"
    shutil.copytree(repo / "fixtures/failing", checkout)
    token = secrets.token_hex(32)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = str(listener.getsockname()[1])
    env = {**os.environ, "ASSURANCE_TOKEN": token, "ASSURANCE_PORT": port,
           "ASSURANCE_WORKSPACE": str(checkout), "ASSURANCE_PROJECT_ID": "demo-project",
           "ASSURANCE_CHECKOUT_ID": "demo-checkout"}
    compose_args = ["docker", "compose", "-p", f"assurance-http-{secrets.token_hex(4)}"]

    def compose(*args, capture=False):
        return subprocess.run(
            [*compose_args, *args], cwd=repo, env=env, check=True, text=True, capture_output=capture,
        ).stdout

    def call(path, body=None, key=None, auth=True):
        headers = {"Authorization": f"Bearer {token}"} if auth else {}
        if key:
            headers["Idempotency-Key"] = key
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        with closing(HTTPConnection("127.0.0.1", api_port, timeout=3)) as connection:
            connection.request("GET" if body is None else "POST", path, body=data, headers=headers)
            with connection.getresponse() as response:
                return response.status, json.load(response)

    def start(recreate=False):
        compose(
            "up", "--wait", "--wait-timeout", "40", "--no-build",
            *(["--force-recreate"] if recreate else []), "scan-api",
        )
        address = compose("port", "scan-api", "8080", capture=True).strip()
        assert address.startswith("127.0.0.1:"), address
        return int(address.rsplit(":", 1)[1])

    def wait_for(path, statuses):
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            try:
                code, run = call(path)
                if code == 200 and (not statuses or run["status"] in statuses):
                    return run
            except (OSError, HTTPException):
                pass
            time.sleep(0.2)
        raise AssertionError(f"Timed out waiting for {path}: {statuses}")

    try:
        api_port = start()
        wait_for("/runs", [])
        assert call("/runs", auth=False)[0] == 401
        assert call("/runs", {"workspace": "/other"})[0] == 400
        code, requested = call("/runs", {"session_id": "iteration"}, "request-1")
        assert code == 202 and requested["status"] == "queued"
        first = requested["run_id"]
        code, duplicate = call("/runs", {"session_id": "iteration"}, "request-1")
        assert code == 200 and duplicate["run_id"] == first
        assert call("/runs", {"session_id": "other"}, "request-1")[0] == 409
        failed = wait_for(f"/runs/{first}", ["findings"])
        assert failed["report"]["run_id"] == first
        assert [len(c["findings"]) for c in failed["report"]["checks"]] == [1, 1]

        shutil.copyfile(repo / "fixtures/passing/app/handler.js", checkout / "app/handler.js")
        shutil.copyfile(repo / "fixtures/passing/infra/main.tf", checkout / "infra/main.tf")
        code, requested = call("/runs", {"session_id": "iteration"}, "request-2")
        assert code == 202
        second = requested["run_id"]
        passed = wait_for(f"/runs/{second}", ["passed"])
        assert failed["report"]["source"]["snapshot_digest"] != passed["report"]["source"]["snapshot_digest"]
        assert passed["report"]["run_id"] == second
        assert [r["session_id"] for r in call("/runs")[1]["runs"]] == ["iteration", "iteration"]
        print("Verified findings, host edits, passing rescan, session history and idempotent retries.", flush=True)

        cli = json.loads(compose("run", "--rm", "-T", "scanner", capture=True))
        assert cli["checks"] == passed["report"]["checks"]
        assert cli["source"] == passed["report"]["source"]
        assert cli["policy_digest"] == passed["report"]["policy_digest"]

        (checkout / ".humbler.json").rename(checkout / "assurance.json")
        include = {"include": ["app/handler.js"]}
        code, focused = call("/runs", include, "focused-app")
        assert code == 202 and focused["scope"] == {"mode": "focused", **include}
        assert call("/runs", {"include": ["infra/main.tf"]}, "focused-app")[0] == 409
        assert call("/runs", {"include": ["../app/handler.js"]})[0] == 400
        focused = wait_for(f"/runs/{focused['run_id']}", ["passed"])
        assert focused["report"]["checks"][0]["input_paths"] == ["app/handler.js"]
        assert [check["scanner"] for check in focused["report"]["checks"]] == ["semgrep"]
        assert focused["report"]["policy_digest"] == passed["report"]["policy_digest"]
        (checkout / "assurance.json").rename(checkout / ".humbler.json")
        print("Verified focused scope, legacy policy fallback, path validation and scope-aware retries.", flush=True)

        code, requested = call("/runs", {"session_id": "recovery"}, "request-3")
        assert code == 202
        running_id = requested["run_id"]
        wait_for(f"/runs/{running_id}", ["running"])
        code, requested = call("/runs", {"session_id": "recovery"}, "request-4")
        assert code == 202
        queued_id = requested["run_id"]
        assert call(f"/runs/{queued_id}")[1]["status"] == "queued"
        compose("kill", "scan-worker")
        api_port = start(recreate=True)
        wait_for("/runs", [])
        interrupted = wait_for(f"/runs/{running_id}", ["interrupted"])
        assert interrupted["report"] is None
        wait_for(f"/runs/{queued_id}", ["passed"])
        assert call(f"/runs/{first}")[1]["report"] == failed["report"]
        assert call(f"/runs/{second}")[1]["report"] == passed["report"]
        print("Verified CLI parity, interrupted scans, resumed queued work and history after replacement.", flush=True)

        check = subprocess.run(
            [*compose_args, "exec", "-T", "scan-worker", "touch", "/workspace/write-probe"],
            cwd=repo, env=env, capture_output=True, text=True,
        )
        assert check.returncode != 0 and "Read-only file system" in check.stderr
        assert not (checkout / "write-probe").exists()
        print("The scan service cannot write to the checkout.", flush=True)
    finally:
        compose("down", "-v")
