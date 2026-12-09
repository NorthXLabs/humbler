#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
image=${ASSURANCE_IMAGE:-northx-agent-assurance:dev}
output=${1:?Give an existing or new output directory outside the fixtures.}
mkdir -p "$output"
output=$(cd "$output" && pwd)

scan() {
  local fixture=$1 environment=$2 expected=$3 policy=$4 report=$5 actual
  local workspace=${6:-"$repo/fixtures/$fixture"}
  if docker run --rm --network none --read-only --tmpfs /tmp \
      --user "$(id -u):$(id -g)" \
      --mount "type=bind,src=$workspace,dst=/workspace,readonly" \
      --mount "type=bind,src=$output,dst=/reports" \
      "$image" --workspace /workspace --policy "$policy" \
      --report "/reports/$report.json" --environment "$environment"; then
    actual=0
  else
    actual=$?
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo "Expected exit $expected for $report, got $actual." >&2
    return 1
  fi
}

scan failing local 1 .humbler.json failing-local
scan failing ci 1 .humbler.json failing-ci
scan passing local 0 .humbler.json passing-local
scan passing ci 0 .humbler.json passing-ci
scan passing ci 2 missing.json incomplete-ci
scan passing ci 2 assurance-invalid-rule.json invalid-rule-ci

workspaces=$(mktemp -d)
trap 'rm -rf "$workspaces"' EXIT
python3 - "$repo/fixtures/passing" "$workspaces" <<'PYTHON'
import json
from pathlib import Path
import shutil
import sys

fixture, root = map(Path, sys.argv[1:])
policy = json.loads((fixture / ".humbler.json").read_text())
for name, files, scanners in (
    ("app-only", ("app", "semgrep-rules.json"), ("semgrep",)),
    ("generic", ("app", "semgrep-rules.json"), ("semgrep",)),
    ("infra-only", ("infra",), ("checkov",)),
    ("missing-infra", ("app", "semgrep-rules.json"), ("semgrep", "checkov")),
    ("empty-policy", (), ()),
):
    workspace = root / name
    workspace.mkdir()
    for entry in files:
        source = fixture / entry
        if source.is_dir():
            shutil.copytree(source, workspace / entry)
        else:
            shutil.copy2(source, workspace / entry)
    configured = {"schema_version": 1, **{scanner: policy[scanner].copy() for scanner in scanners}}
    if name == "generic":
        configured["semgrep"]["root"] = "."
        rules = {"rules": [{
            "id": "generic-scope-fixture",
            "languages": ["generic"],
            "message": "An example generic rule.",
            "severity": "WARNING",
            "pattern": "HUMBLER_GENERIC_SCOPE_SENTINEL",
        }]}
        (workspace / "semgrep-rules.json").write_text(json.dumps(rules))
    (workspace / ".humbler.json").write_text(json.dumps(configured))
PYTHON

scan passing ci 0 .humbler.json app-only "$workspaces/app-only"
scan passing ci 0 .humbler.json infra-only "$workspaces/infra-only"
scan passing ci 0 .humbler.json generic-root "$workspaces/generic"
scan passing ci 2 .humbler.json missing-infra "$workspaces/missing-infra"
scan passing ci 2 .humbler.json empty-policy "$workspaces/empty-policy"

python3 - "$output" <<'PYTHON'
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
def read(name):
    return json.loads((root / f"{name}.json").read_text())

for fixture, status in [("failing", "findings"), ("passing", "passed")]:
    local, ci = (read(f"{fixture}-{mode}") for mode in ("local", "ci"))
    assert local["status"] == ci["status"] == status
    assert local["policy_digest"] == ci["policy_digest"]
    assert local["source"]["snapshot_digest"] == ci["source"]["snapshot_digest"]
    assert local["checks"] == ci["checks"]
    checks = {c["scanner"]: c for c in local["checks"]}
    assert set(checks) == {"semgrep", "checkov"}
    if status == "findings":
        app, = checks["semgrep"]["findings"]
        infra, = checks["checkov"]["findings"]
        assert (app["rule"], app["path"], app["line"]) == (
            "avoid-full-event-logging", "app/handler.js", 2
        )
        assert (infra["rule"], infra["path"]) == ("CKV_AWS_21", "infra/main.tf")
    else:
        assert all(c["status"] == "passed" for c in checks.values())

assert read("incomplete-ci")["status"] == "incomplete"
invalid_rule = read("invalid-rule-ci")
assert invalid_rule["status"] == "incomplete"
assert {c["scanner"]: c["status"] for c in invalid_rule["checks"]} == {
    "semgrep": "passed", "checkov": "incomplete",
}
for fixture, scanner in [("app-only", "semgrep"), ("infra-only", "checkov")]:
    report = read(fixture)
    assert report["status"] == "passed"
    check, = report["checks"]
    assert (check["scanner"], check["status"]) == (scanner, "passed")

generic = read("generic-root")
assert generic["status"] == "passed"
check, = generic["checks"]
assert check["input_paths"] == ["app/handler.js"]

missing = read("missing-infra")
assert missing["status"] == "incomplete"
assert {c["scanner"]: c["status"] for c in missing["checks"]} == {
    "semgrep": "passed", "checkov": "incomplete",
}
assert read("empty-policy")["status"] == "incomplete"
print("Verified combined, app-only, and infra-only policies, incomplete scans, and matching local/CI reports.")
PYTHON
