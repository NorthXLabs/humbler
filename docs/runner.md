# Run the scan example

The CLI runs Semgrep against the selected application files and Checkov against Terraform. It writes a JSON report and prints a short summary to stderr. Both scanners run in the same container with network access disabled at runtime.

The npm wrapper lets a developer pass a checkout path directly. It requires Node.js 22 or newer and a local Docker engine. From a source checkout, run the wrapper from any directory. It builds the scanner image locally on first use:

```sh
node /path/to/agent-assurance/bin/scanner.mjs "/path/to/your/app"
```

Omit the path to scan the current directory. The wrapper mounts the checkout read-only, prints the scanner's JSON to stdout, and forwards Docker's exit code. Redirect stdout to a separate report file if you want to keep it.

Run Humbler directly from GitHub.

```sh
npx northxlabs/humbler .
```

Humbler builds and caches its image in your local Docker engine. The first
build may download the base image and scanner dependencies.

See the [command reference](../README.md#command-reference) for all CLI commands and flags.

## Choose scanner versions

Humbler pins Semgrep and Checkov by default. To use a different version,
pass its exact version number directly to the CLI.

```sh
npx northxlabs/humbler . --checkov-version 3.2.531
npx northxlabs/humbler start . --checkov-version 3.2.531
```

Use `--semgrep-version` to choose Semgrep. A plain `start .` remembers the
checkout's last selection. To switch versions, run `stop .` and then `start .`
with the desired version flags. The SQLite history survives the restart.
Each live scan records the scanner versions it used, and the dashboard shows
those versions on the saved run. For a one-shot scan, choose either the
version flags or a custom image with
`--image`.

## Configure scan scope

Adapt the [sample policy](../fixtures/passing/.humbler.json) to your checkout.
Declare `semgrep` for application code, `checkov` for Terraform, or both.
Each scanner needs its own source directory. Semgrep also needs file extensions
and a [local rules file](../fixtures/passing/semgrep-rules.json). Checkov needs
rule IDs. A full scan is incomplete if any configured scanner has no matching
inputs. Findings block the scan. Unusable scanner results and unexpected
skipped checks make it incomplete. Hidden paths and
external Terraform modules are outside the sample's scan scope.

## Run from a source checkout

From this checkout, try the failing fixture with one command:

```sh
docker compose run --build --rm scanner
```

The sample intentionally returns exit `1` and reports two findings. Once the image exists locally, run `docker compose run --rm scanner`. To save just the JSON, use:

```sh
docker compose run --rm -T scanner > scan.json
```

Set `ASSURANCE_WORKSPACE` to a different source directory if it contains an `.humbler.json` policy. Compose mounts it read-only. The demo lets the launcher handle the local image build.

To verify all fixtures from the source checkout:

```sh
docker build -t northx-agent-assurance:dev .
report_dir=$(mktemp -d)
bash scripts/verify-runner.sh "$report_dir"
```

The verification script requires Bash, Docker and Python 3 on the host. It runs the same scanner image with the local and CI labels and compares the scope, findings and gate decision. The GitHub Actions workflow uses that script and retains the JSON files.

To try changes to Humbler itself against another repo, build a development
image in the Humbler checkout and pass its local Docker tag to a one-shot
scan. The image contains the Humbler runner and both scanners. The build
command creates the tag in your local Docker engine.

```sh
docker build -t northx-agent-assurance:dev .
cd /path/to/checkout
npx northxlabs/humbler . --image northx-agent-assurance:dev
```

From the repo you want to scan, run the existing image directly:

```sh
docker run --rm --network none --read-only --tmpfs /tmp \
  --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$PWD,dst=/workspace,readonly" \
  northx-agent-assurance:dev
```

JSON goes to stdout and the readable summary goes to stderr. To save JSON without modifying the workspace, add `> /path/outside/the/checkout/scan.json` to the Docker command. You can also use `--report PATH` with a separately mounted output directory.

CI passes `--environment ci` and uploads the report even when the command fails. Exit `0` means the declared checks passed, `1` means they reported a blocking finding, and `2` means a required scan was incomplete. A passing report covers the configured inputs and rules. It does not establish that the application meets its requirements.

The report records the selected input paths, the source snapshot and policy digests, and the scanner versions. Git commit and dirty state are included when the mounted checkout exposes its Git metadata. The snapshot is a copy of the saved files the scanners read. Run it after an edit batch to avoid mixing concurrent edits in the capture.
