<p align="center">
  <img src="assets/humbler-header-v2.png" alt="Humbler wordmark beside a NorthX humble pie" width="640">
</p>

<p align="center"><strong>A polite reality check for coding agents.</strong></p>

Humbler runs [Semgrep](https://docs.semgrep.dev/) on application code and
[Checkov](https://www.checkov.io/1.Welcome/What%20is%20Checkov.html) on
[Terraform](https://developer.hashicorp.com/terraform/intro). An IDE agent can
request a focused scan while it works. CI can run the same checks against
the submitted change.

A NorthX Labs companion to *When Agentic Development Outruns Code Review*.

## Quickstart

Use Node.js 22 or later and a running Docker engine for scans. From your repo
root, preview and confirm a starter configuration, then run the scan:

```sh
npx northxlabs/humbler init
npx northxlabs/humbler .
```

Use the arrow keys and Enter to choose JavaScript, Terraform, or both and to
confirm setup. The JavaScript starter checks for
direct console logging of environment values, and the Terraform starter checks
S3 bucket versioning. Review those rules before relying on the result.

For a noninteractive preview, use `init --template javascript --dry-run`. Use
`--yes` in place of `--dry-run` to write after approval. Use `--app-root` or
`--infra-root` to choose a checkout-relative directory. Existing policy and
rule files are protected. Normal scans never prompt for setup.

The first run may take longer while Docker builds the scanner. To try it with
a ready-made policy, follow the [Humbler demo](https://github.com/NorthXLabs/humbler-demo).

## Use it in an IDE

Give your agent this one-time setup prompt:

> Run `npx northxlabs/humbler --agent-help`. Read the output and add the scan
> workflow to this repo's `AGENTS.md`, preserving existing instructions. If
> there is no `.humbler.json`, propose one for review before creating it.

Then give the agent a normal coding task. It can start Humbler, queue a
focused scan, and fetch the result while it works.

```sh
npx northxlabs/humbler start .
npx northxlabs/humbler check --include PATH_TO_FILE
npx northxlabs/humbler status RUN_ID
```

Use a checkout-relative path and the run ID returned by `check`. Live scans
use Docker Compose. To open the dashboard, use the `dashboard` URL printed by
`start` and paste the contents of `token_file` into the connection form.
Approve Docker or localhost access if your IDE asks.

## Run in CI

Run the full scan from the checkout with the same repo policy.

```sh
npx northxlabs/humbler . --environment ci > humbler-report.json
```

The one-shot command returns `0` for a pass, `1` for findings, and `2` for an
incomplete scan. Run the project's behaviour tests alongside it.

## Review a report with Strands

The optional review command uses a [Strands agent](https://github.com/strands-agents/sdk-typescript)
to inspect scan coverage and findings, suggest a next action, and identify what
still needs a behaviour test or human review. To use the default local provider, start [Ollama](https://ollama.com/)
and make a tool-capable model available locally. The default is `qwen3.5:9b`.
Before inference, `review` checks that Ollama is reachable and the selected model
is installed. If the server reports model capabilities, the model needs tool
calling. If a check fails, the command prints how to start Ollama or choose a
compatible model and exits with code `2`.

```sh
ollama pull qwen3.5:9b
npx northxlabs/humbler . > humbler-report.json
npx northxlabs/humbler review humbler-report.json --model qwen3.5:9b \
  --requirement "Empty uploads should leave no record."
```

Run these as separate commands so the review remains available if the scan exits
with findings. You can also give it the JSON from `status` for a completed live run.
Use `--context PATH` to pass a local UTF-8 ticket export, requirements document
design note, or source file. Repeat it for up to four files with a combined limit of 12 KiB.
The agent compares the stated acceptance criteria with the scan evidence and
calls out what still needs testing or review. Use `--requirement` for a short
requirement inline.

Ollama runs locally at `127.0.0.1:11434`. To opt in to OpenAI, set
`OPENAI_API_KEY` in your environment and run:

```sh
npx northxlabs/humbler review humbler-report.json --provider openai --context app/intake.js
```

OpenAI uses `gpt-4.1-mini` by default. Use `--model` to select a different
tool-capable model for either provider. Selecting OpenAI sends scan evidence
and any supplied source, context, or requirement to the OpenAI API. Humbler
uses the selected provider for the entire review.

Both providers use the same review checklist. With source, the agent traces
inputs to side effects and proposes tests for open questions. With scan evidence
alone, it reports what the checks can establish. Use `--json` for advisory
output, provider and model names, and a record of evidence tool calls. Regular
scans require Node.js and Docker. CI uses the static scan's exit code.

## Command reference

The examples use `humbler` as shorthand for `npx northxlabs/humbler`.

| Command | What it does |
| --- | --- |
| `humbler init [path]` | Previews and creates a starter scan policy. |
| `humbler [path]` | Runs a one-shot scan. Omit the path to scan the current directory. |
| `humbler start [path]` | Starts or reuses a live scanner for a checkout. |
| `humbler check` | Queues a live scan and immediately returns its run ID. |
| `humbler status RUN_ID` | Reads the current state and any completed results once. |
| `humbler review REPORT.json` | Uses Strands to review saved scan evidence with Ollama or OpenAI. |
| `humbler stop [path]` | Stops the live scanner and keeps its run history. |
| `humbler connect --port PORT --token-file FILE` | Registers an instance you already started manually. |
| `humbler --agent-help` | Prints setup and scan instructions for an IDE agent. |
| `humbler --help` or `humbler -h` | Lists commands and options. |

### One-shot scan options

| Option | What it does |
| --- | --- |
| `--image REF` | Uses an existing image with the Humbler runner and both scanners. Use this option on its own or select scanner versions with the flags below. |
| `--policy PATH` | Selects a policy file relative to the checkout. The default is `.humbler.json`. |
| `--environment local\|ci` | Labels the report. The default is `local`. |

### Scanner versions

Use `--semgrep-version VERSION` or `--checkov-version VERSION` on a one-shot scan
or on `start`. Supply an exact version such as `3.2.531`. Humbler builds or reuses a
local Docker image with the requested versions and records them in the scan report.
To change versions for a checkout, restart its live scanner with the desired flags.

```sh
npx northxlabs/humbler stop .
npx northxlabs/humbler start . --checkov-version 3.2.531
```

A plain `start .` remembers the last selection. Stopping and starting preserves
the checkout's SQLite run history. The dashboard shows the scanner versions
recorded for each run, including runs made before the switch.

### Live scan options

| Option | What it does |
| --- | --- |
| `--workspace PATH` | Explicitly selects the checkout for a live command. Use it for a folder outside Git. With `start` and `stop`, it replaces the positional path. |
| `check --include PATH` | Narrows the scan to a file or folder relative to the checkout. Repeat for multiple paths. A Terraform selection scans the configured Terraform root for context. |
| `check --session ID` | Groups related requests in run history. |
| `check --request-key ID` | Reuses the same run ID when retrying an identical submission. |
| `connect --port PORT` | Selects the localhost port of a manually started instance. |
| `connect --token-file FILE` | Reads the token from a private local file. |

## More detail

- [Scan policy, Docker, and reports](docs/runner.md)
- [Dashboard and local API](docs/local-api.md)

## License

Humbler is licensed under the [GNU Affero General Public License v3.0](LICENSE.md).
