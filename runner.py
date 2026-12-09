"""One-shot application and Terraform checks for development and CI."""

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from uuid import uuid4


class IncompleteScan(Exception):
    """A required check could not establish a result."""


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def digest(value):
    if not isinstance(value, bytes):
        value = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(value).hexdigest()


def safe_path(root, relative):
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute():
        raise IncompleteScan("Policy paths must be relative to the workspace.")
    current = root
    for part in Path(relative).parts:
        if part == "..":
            raise IncompleteScan("Policy paths cannot leave the workspace.")
        current = current / part
        if current.is_symlink():
            raise IncompleteScan("Symlinked policy and scan paths are unsupported.")
    return current


def within(path, parent):
    return path == parent or parent in path.parents


def collect(root, target, suffixes, snapshot, selected=()):
    if not target.is_dir():
        raise IncompleteScan("Scan root is missing or is not a directory.")
    paths = {}
    for directory, children, files in os.walk(target, followlinks=False):
        folder = Path(directory)
        children[:] = [
            name for name in children if not name.startswith(".")
            and (not selected or any(within(folder / name, path) or within(path, folder / name)
                                     for path in selected))
        ]
        if any((folder / name).is_symlink() for name in children):
            raise IncompleteScan("Symlinked directories inside scan roots are unsupported.")
        for name in sorted(files):
            source = folder / name
            if source.suffix not in suffixes or name.startswith("."):
                continue
            if selected and not any(within(source, path) for path in selected):
                continue
            if source.is_symlink() or not source.is_file():
                raise IncompleteScan("Scan inputs must be regular files.")
            relative = source.relative_to(root)
            content = source.read_bytes()
            paths[relative.as_posix()] = digest(content)
            destination = snapshot / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(content)
    if not paths and not selected:
        raise IncompleteScan("Scan scope contains no files with the configured extensions.")
    return paths


def run_process(args, cwd, timeout=120, *, config_dir=None):
    env = {"PATH": os.defpath + ":/usr/local/bin", "HOME": str(cwd), "LANG": "C.UTF-8",
           "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_OPTIONAL_LOCKS": "0",
           "SEMGREP_ENABLE_VERSION_CHECK": "0", "CHECKOV_LOG_LEVEL": "ERROR"}
    if config_dir is not None:
        env["XDG_CONFIG_HOME"] = str(config_dir)
    try:
        return subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True,
                              check=False, timeout=timeout)
    except FileNotFoundError as exc:
        raise IncompleteScan(f"Executable not available: {args[0]}.") from exc
    except subprocess.TimeoutExpired as exc:
        raise IncompleteScan(f"{args[0]} timed out.") from exc


def scanner_version(scanner, cwd):
    result = run_process([scanner, "--version"], cwd, timeout=30)
    value = result.stdout.strip()
    if result.returncode or not re.fullmatch(r"\d+\.\d+\.\d+(?:[.a-zA-Z0-9+-]*)", value):
        raise IncompleteScan(f"Could not determine {scanner} version.")
    return value


def scanner_output(args, cwd, accepted_codes, *, config_dir=None):
    result = run_process(args, cwd, config_dir=config_dir)
    if result.returncode not in accepted_codes:
        raise IncompleteScan(f"{args[0]} exited unexpectedly with status {result.returncode}.")
    try:
        data = json.loads(result.stdout)
    except ValueError as exc:
        raise IncompleteScan(f"{args[0]} produced invalid JSON.") from exc
    if not isinstance(data, dict):
        raise IncompleteScan(f"{args[0]} produced an unexpected report shape.")
    return data, result.returncode


def finding_path(value, scope, target, snapshot):
    if not isinstance(value, str) or not value:
        raise IncompleteScan("Scanner reported an invalid file path.")
    if value.startswith(f"{snapshot}/"):
        value = value[len(str(snapshot)) + 1:]
    path = PurePosixPath(value.lstrip("/"))
    if ".." not in path.parts:
        for candidate in (path.as_posix(), (PurePosixPath(target) / path).as_posix()):
            if candidate in scope:
                return candidate
    raise IncompleteScan("Scanner reported a file outside the captured scope.")


def scan_semgrep(target, snapshot, scope, rule_path):
    command = ["semgrep", "scan", "--json", "--strict", "--metrics=off", "--no-git-ignore",
               "--disable-nosem", "--no-rewrite-rule-ids", "--config", str(rule_path), target]
    # Generic rules can scan any file, including Semgrep's own state if it lands in the snapshot.
    report, _ = scanner_output(command, snapshot, {0}, config_dir=rule_path.parent)
    if report["errors"]:
        raise IncompleteScan("Semgrep reported scan or rule errors.")
    scanned = {finding_path(path, scope, target, snapshot) for path in report["paths"]["scanned"]}
    if scanned != scope.keys():
        raise IncompleteScan("Semgrep did not scan every file in the declared scope.")
    findings = []
    for item in report["results"]:
        extra = item["extra"]
        findings.append({
            "rule": item["check_id"], "path": finding_path(item["path"], scope, target, snapshot),
            "line": item["start"]["line"], "severity": extra["severity"], "message": extra["message"],
        })
    return findings


def scan_checkov(target, snapshot, scope, rules):
    command = ["checkov", "--directory", target, "--framework", "terraform", "--check",
               ",".join(rules), "--skip-download", "--output", "json", "--compact", "--quiet"]
    report, code = scanner_output(command, snapshot, {0, 1})
    summary, results = report["summary"], report["results"]
    if summary["parsing_errors"] or summary["skipped"]:
        raise IncompleteScan("Checkov reported parsing errors or skipped required checks.")
    failed = results["failed_checks"]
    if summary["passed"] + summary["failed"] == 0 or summary["failed"] != len(failed):
        raise IncompleteScan("Checkov did not produce evidence of evaluated controls.")
    if code != int(bool(failed)):
        raise IncompleteScan("Checkov exit status did not agree with its findings.")
    findings = []
    for item in failed:
        findings.append({
            "rule": item["check_id"], "path": finding_path(item["file_path"], scope, target, snapshot),
            "line": (item.get("file_line_range") or [None])[0],
            "severity": item.get("severity"), "message": item["check_name"],
            "resource": item.get("resource"),
        })
    return findings


def git_identity(workspace):
    commands = ["git", "-c", f"safe.directory={workspace}", "-c", "core.fsmonitor=false"]
    try:
        commit = run_process([*commands, "rev-parse", "--verify", "HEAD"], workspace, timeout=10)
        status = run_process([*commands, "status", "--porcelain", "--untracked-files=normal"],
                             workspace, timeout=10)
    except IncompleteScan:
        return {"commit": None, "dirty": None}
    return {"commit": commit.stdout.strip() if commit.returncode == 0 else None,
            "dirty": bool(status.stdout.strip()) if status.returncode == 0 else None}


def read_config_json(path, label, missing_message):
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        raise IncompleteScan(missing_message) from None
    except OSError:
        raise IncompleteScan(f"Could not read {label}. Check that it is a readable file.") from None
    try:
        return json.loads(raw), raw
    except json.JSONDecodeError as exc:
        raise IncompleteScan(f"Invalid JSON in {label} at line {exc.lineno}, column {exc.colno}.") from None
    except UnicodeDecodeError:
        raise IncompleteScan(f"Save {label} as UTF-8 JSON.") from None


def load_policy(workspace, relative):
    if relative is None:
        relative = ".humbler.json"
        label = ".humbler.json"
        missing_message = (
            "No .humbler.json found in the scan directory. Run from a configured checkout, "
            "or run npx northxlabs/humbler init to set up a starter policy."
        )
        if not os.path.lexists(workspace / relative) and os.path.lexists(workspace / "assurance.json"):
            relative = label = "assurance.json"
            missing_message = "The legacy assurance.json policy was removed before it could be read."
    else:
        label = "the file selected by --policy"
        missing_message = "The file selected by --policy was not found. Pass a path relative to the checkout."

    policy, _ = read_config_json(safe_path(workspace, relative), label, missing_message)
    if not isinstance(policy, dict) or policy.get("schema_version") != 1:
        raise IncompleteScan("Expected a policy with schema_version 1.")
    scanners = [name for name in ("semgrep", "checkov") if name in policy]
    if not scanners or any(not isinstance(policy[name], dict) for name in scanners):
        raise IncompleteScan("Configure a semgrep section, a checkov section, or both.")
    for name in scanners:
        root = policy[name].get("root")
        if not isinstance(root, str) or not root:
            raise IncompleteScan(f"Set {name}.root to a checkout-relative directory.")

    rules = None
    if "semgrep" in policy:
        app = policy["semgrep"]
        suffixes = app.get("extensions")
        if not isinstance(suffixes, list) or not suffixes or not all(
            isinstance(ext, str) and re.fullmatch(r"\.[a-zA-Z0-9]+", ext) for ext in suffixes
        ):
            raise IncompleteScan("Semgrep requires an explicit list of source extensions.")
        rules_path = app.get("rules")
        if not isinstance(rules_path, str) or not rules_path:
            raise IncompleteScan("Set semgrep.rules to a checkout-relative JSON rules file.")
        decoded, rules = read_config_json(
            safe_path(workspace, rules_path), "the Semgrep rules file",
            "The Semgrep rules file was not found. Check the checkout-relative path in semgrep.rules.",
        )
        if not isinstance(decoded, dict) or not isinstance(decoded.get("rules"), list) or not decoded["rules"]:
            raise IncompleteScan("Semgrep requires a local JSON rules file with at least one rule.")

    if "checkov" in policy:
        ids = policy["checkov"].get("rules")
        if not isinstance(ids, list) or not ids or not all(
            isinstance(rule, str) and re.fullmatch(r"CKV(?:2)?_[A-Z\d_]+", rule) for rule in ids
        ):
            raise IncompleteScan("Checkov requires explicit local Checkov rule IDs.")
    return policy, rules


def scope_summary(includes):
    return {"mode": "focused" if includes else "full", "include": list(includes)}


def scan(workspace, policy_path, origin, *, run_id=None, includes=()):
    report = {"schema_version": 1, "run_id": run_id or str(uuid4()), "started_at": timestamp(),
              "environment": origin, "source": git_identity(workspace), "checks": [],
              "scope": scope_summary(includes)}
    try:
        policy, rules = load_policy(workspace, policy_path)
        selected = [safe_path(workspace, relative) for relative in includes]
        for path in selected:
            if not path.is_file() and not path.is_dir():
                raise IncompleteScan(f"Requested path is missing: {path.relative_to(workspace).as_posix()}.")
        report["policy_digest"] = digest({"config": policy, "semgrep_rules": digest(rules) if rules is not None else None})
        with tempfile.TemporaryDirectory(prefix="assurance-") as directory:
            scratch = Path(directory)
            rule_path = scratch / "rules.json"
            if rules is not None:
                rule_path.write_bytes(rules)
            inputs = {}
            snapshots = {}
            for scanner in ("semgrep", "checkov"):
                if scanner not in policy:
                    continue
                suffixes = policy[scanner]["extensions"] if scanner == "semgrep" else [".tf"]
                check = {"scanner": scanner, "findings": [], "status": "incomplete"}
                try:
                    target = safe_path(workspace, policy[scanner]["root"])
                    check["root"] = target.relative_to(workspace).as_posix()
                    snapshot = scratch / scanner
                    if selected and scanner == "checkov":
                        # Checkov needs the whole Terraform root to resolve resource references.
                        if not any(within(target, path) or (within(path, target)
                                   and (path.is_dir() or path.suffix == ".tf")) for path in selected):
                            continue
                        scope = collect(workspace, target, suffixes, snapshot)
                    else:
                        scope = collect(workspace, target, suffixes, snapshot, selected)
                    if not scope:
                        continue
                    inputs[scanner] = scope
                    snapshots[scanner] = snapshot
                    check["input_paths"] = sorted(scope)
                except IncompleteScan as exc:
                    check["reason"] = str(exc)
                except (TypeError, ValueError, OSError):
                    check["reason"] = "Could not capture the declared scan inputs."
                report["checks"].append(check)
            if not report["checks"]:
                raise IncompleteScan("The requested paths contain no inputs in the configured scan scope.")

            for check in report["checks"]:
                scanner = check["scanner"]
                if scanner not in snapshots:
                    continue
                snapshot, scope, root = snapshots[scanner], inputs[scanner], check["root"]
                try:
                    check["version"] = scanner_version(scanner, scratch)
                    if scanner == "semgrep":
                        findings = scan_semgrep(root, snapshot, scope, rule_path)
                    else:
                        findings = scan_checkov(root, snapshot, scope, policy[scanner]["rules"])
                    check["findings"] = sorted(findings, key=lambda f: (f["path"], f["line"] or 0, f["rule"]))
                    check["status"] = "findings" if findings else "passed"
                except IncompleteScan as exc:
                    check["reason"] = str(exc)
                except (KeyError, TypeError, ValueError, OSError):
                    check["reason"] = f"{scanner} did not return a usable report for the declared checks."
            report["source"]["snapshot_digest"] = digest(inputs) if len(inputs) == len(report["checks"]) else None
    except IncompleteScan as exc:
        report["reason"] = str(exc)
    except (KeyError, TypeError, ValueError, OSError):
        report["reason"] = "Could not read or validate the scan policy and local rules."
    statuses = {check["status"] for check in report["checks"]}
    if "reason" in report or "incomplete" in statuses:
        report["status"], code = "incomplete", 2
    elif "findings" in statuses:
        report["status"], code = "findings", 1
    else:
        report["status"], code = "passed", 0
    report["finished_at"] = timestamp()
    return report, code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--policy", help="Policy path relative to the checkout (default: .humbler.json)")
    parser.add_argument("--report", default="-", help="JSON report path, or - for stdout.")
    parser.add_argument("--environment", choices=["local", "ci"], default="local")
    args = parser.parse_args()
    workspace = args.workspace.resolve()
    output = None if args.report == "-" else Path(args.report).resolve()
    if output is not None and (output == workspace or workspace in output.parents):
        parser.error("Write the report outside the source workspace.")
    report, code = scan(workspace, args.policy, args.environment)
    try:
        if output is None:
            json.dump(report, sys.stdout, indent=2)
            sys.stdout.write("\n")
            sys.stdout.flush()
        else:
            with tempfile.NamedTemporaryFile(mode="w", dir=output.parent, delete=False) as temporary:
                temporary_path = Path(temporary.name)
                try:
                    json.dump(report, temporary, indent=2)
                    temporary.write("\n")
                    temporary.close()
                    temporary_path.replace(output)
                finally:
                    temporary_path.unlink(missing_ok=True)
    except OSError:
        print("Could not write the scan report.", file=sys.stderr)
        return 2
    destination = output if output is not None else "stdout"
    print(f"{report['status']}: {destination}", file=sys.stderr)
    if "reason" in report:
        print(report["reason"], file=sys.stderr)
    for check in report["checks"]:
        print(f"{check['scanner']}: {check['status']}", file=sys.stderr)
        if "reason" in check:
            print(f"  {check['reason']}", file=sys.stderr)
        for item in check["findings"]:
            print(f"  {item['path']}:{item['line'] or '?'} {item['rule']}: {item['message']}", file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
