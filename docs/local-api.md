# Use the local scan API

The HTTP service runs the same checks as the one-shot CLI. The agent edits the checkout on the host and sends a request after saving an edit. Each queued scan reads the saved files when the worker starts. SQLite holds the requests, status and full reports in a separate Docker volume. Only the worker mounts the source, and it runs with networking disabled.

## Start a scanner for a checkout

Start a local Docker engine before using Humbler. The target checkout needs a root
`.humbler.json` policy. An IDE agent can start
the scanner as its first step. To start it yourself from a source checkout, run:

```sh
node /path/to/agent-assurance/bin/assurance.mjs start /path/to/your/checkout
```

Use `humbler` or `assurance` directly if the package is installed. When using
npx, append the subcommand to the same package reference you used to start the scanner. The launcher mounts the checkout read-only, asks Docker for an available loopback port, and stores the connection and token outside the checkout. It prints the dashboard URL and the token file location. If you use the dashboard, copy the token from that file and paste it into the connection form.

On cold startup, Humbler checks the root policy and Docker access. It builds the
scanner image locally if the current tool version has no cached image. Later starts
reuse it. If the IDE blocks Docker, request approval for the start command.

Start once per checkout or worktree. IDEs opened to the same folder share a worker, token and queue. Separate worktrees can run in parallel on distinct ports. Use `start --semgrep-version` or
`start --checkov-version` with an exact version to choose a different scanner
build. The checkout keeps that choice on later starts. Stop the instance
before changing its scanner versions. `assurance stop /path/to/your/checkout` stops a launcher-managed instance and keeps its history.

For a scanner already started manually with Compose, use `assurance connect --workspace /absolute/path/to/mounted-checkout --port 8787 --token-file /path/to/private-token`. The token file must have private permissions.

## Request scans from an IDE agent

Give the IDE agent this one-time setup prompt from the target checkout:

> Run `npx northxlabs/humbler --agent-help`. Read the output and add the scan workflow to this repository's `AGENTS.md`. Preserve existing instructions. If there is no `.humbler.json`, propose one for review before creating it.

For a repo without a Humbler policy, ask the agent to propose one first. The help output describes how to inventory languages and source roots, select local rules, and identify gaps. Review the proposed scope before it writes the policy. A first full scan then shows which inputs each check actually covered.

If you're running from source, use `node /path/to/agent-assurance/bin/humbler.mjs --agent-help` in the prompt. If you started Humbler with `npx`, use that same package reference with `--agent-help`. The prompt does not need a token. Give the agent your normal coding task after setup. The agent runs
`humbler start` before its first scan. The launcher reuses an existing scanner. If the IDE requires approval to start Docker or reach localhost, approve the specific Humbler command.

From within the connected Git worktree:

```sh
assurance check --include app/handler.js --session edit-lambda
assurance status <run-id>
assurance check --session edit-lambda
```

Pass `--workspace` for a folder outside Git. `check` returns the run ID after the API accepts the request. `status` reads a run once. Both return JSON. A successful request exits zero. Read the status field to distinguish a passing scan from findings, and use the one-shot `scanner` command for CI exit-code gating.

`--include` can be repeated with checkout-relative files or directories. It narrows the existing scan policy. Terraform selections run the complete configured Terraform root for resource context. A focused request with no eligible files is incomplete. The report and dashboard mark the scope as focused, and the report lists the inputs each check actually used. Omit `--include` for the full configured scan.

Use the same session ID to link attempts. An optional `--request-key` lets you safely retry the same submission. Use a new key after editing. The worker captures saved files when it starts. Request a fresh scan after changing the scanned source. The CLI does not verify freshness automatically.

Queued requests resume when the service starts again. A run interrupted during scanning stays visible as interrupted. Reissue it as a new scan if needed. Compose preserves the history volume across container replacement. Use `docker compose stop scan-api scan-worker` to stop both services.

## IDE shell access

The IDE agent's shell needs permission to connect to the scanner's localhost
port. If a scan works from your terminal but fails from the IDE while the
dashboard is reachable, check the IDE sandbox or command approval policy.
The scanner worker still runs with networking disabled.

## Verify the workflow

With the scanner image built, run `python3 scripts/verify-local-api.py` from the tool repo. The check creates a disposable Compose project, edits a synthetic checkout, compares the API report with a CLI scan, and recreates the services to verify that queued and completed runs survive. It removes its own test containers and volume afterward.
