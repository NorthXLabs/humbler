#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export npm_config_cache="$scratch/npm-cache"

mkdir "$scratch/consumer path, with comma" "$scratch/clean"
cp -R "$repo/fixtures/failing/." "$scratch/consumer path, with comma/"
cp -R "$repo/fixtures/passing/." "$scratch/clean/"
archive=$(cd "$repo" && npm pack --offline --silent --pack-destination "$scratch")
package="$scratch/$archive"

verify() {
  local expected=$1 status=$2 actual
  shift 2
  if npx --yes --package="$package" scanner "$@" > "$scratch/report.json"; then
    actual=0
  else
    actual=$?
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo "Expected exit $expected, got $actual." >&2
    return 1
  fi
  python3 - "$scratch/report.json" "$status" <<'PYTHON'
import json
from pathlib import Path
import sys

report = json.loads(Path(sys.argv[1]).read_text())
assert report["status"] == sys.argv[2]
if report["status"] == "findings":
    assert {check["scanner"]: len(check["findings"]) for check in report["checks"]} == {
        "semgrep": 1, "checkov": 1,
    }
PYTHON
}

cd "$scratch/clean"
verify 1 findings "$scratch/consumer path, with comma"
verify 0 passed
cp assurance-invalid-rule.json assurance.json
verify 0 passed
mv .humbler.json assurance.json
verify 0 passed
verify 2 incomplete --policy missing.json
mkdir "$scratch/setup"
python3 - "$package" "$scratch/setup" <<'PYTHON'
from pathlib import Path
import subprocess
import sys

package, workspace = sys.argv[1:]
command = ["npx", "--yes", f"--package={package}", "humbler", "init", workspace]

def run(*options):
    return subprocess.run(command + list(options), stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, timeout=30)

root = Path(workspace)
result = run()
assert result.returncode == 2 and "Noninteractive setup requires" in result.stderr
result = run("--template", "javascript", "--dry-run")
assert result.returncode == 0 and "avoid-logging-environment-values" in result.stdout
assert not list(root.iterdir())
result = run("--template", "javascript", "--yes")
assert result.returncode == 0, result.stderr
policy = (root / ".humbler.json").read_bytes()
result = run("--template", "terraform", "--yes")
assert result.returncode == 2 and "already exists" in result.stderr
assert (root / ".humbler.json").read_bytes() == policy
PYTHON

echo "Verified the packed npm CLI from a separate checkout."
