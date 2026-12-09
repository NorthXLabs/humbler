#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureScannerImage, scannerBuild } from './image.mjs';

const help = `Usage:
  humbler [path] [options]
  humbler init [path] [--template <name>]
  humbler start [path] [scanner version options]
  humbler stop [path]
  humbler check [--include <path>] [--session <id>] [--request-key <id>]
  humbler status <run-id>
  humbler review <report.json> [--provider ollama|openai] [--model <id>] [--requirement <text>] [--context <path>] [--json]
  humbler connect --port <port> --token-file <file>
  humbler --agent-help
  humbler --help

Run without a subcommand for a one-shot scan. The path defaults to the current
directory. Use --image for a specific Humbler-compatible Docker image, --policy
for a different repo-relative policy file, or --environment ci to label the report.

For one-shot scans and start:
  --semgrep-version <v>  Build with an exact Semgrep version
  --checkov-version <v>  Build with an exact Checkov version

For live commands:
  --workspace <path>     Select the checkout explicitly
  --include <path>       Narrow a check to a checkout-relative path (repeatable)
  --session <id>         Group related checks in run history
  --request-key <id>     Safely retry the same submission
  --port <port>          Local API port for a manually started instance
  --token-file <file>    Private local token file for that instance

Check returns a run ID immediately. Status reads that run once.`;

const agentHelp = `## Set up Humbler for a repository

- Read any existing \`.humbler.json\` and local scanner rules before proposing changes.
  For a new policy, inventory source folders and languages from repository files and manifests.
  Identify generated output, dependencies and other paths outside the intended scope.
- Show the developer the proposed roots, extensions, rule sources and coverage gaps before
  creating or changing the policy. Keep the proposal separate from normal code changes.
- Use \`schema_version: 1\` and configure Semgrep, Checkov, or both. For application code,
  set \`semgrep.root\`, \`semgrep.extensions\` and \`semgrep.rules\`. Use a local JSON rules file
  with rules for each language you claim to cover. For Terraform, set \`checkov.root\` and
  \`checkov.rules\`. Omit the section for a scanner that does not apply to the repository.
- The current runner supports one root per scanner. Choose the narrowest common application
  root for a multilingual repo. Flag generated files that would enter the scope and tell the
  developer if this version cannot describe the desired split.
- After approval, save the policy and rules, add the scan workflow to \`AGENTS.md\`,
  and run a full baseline. Check the report's input paths and evaluated checks against
  the intended scope before calling setup complete.

## Scan changes with Humbler

- Before your first scan in this checkout, run \`humbler start\` from the Git worktree.
  This starts the local scanner if needed and reuses it if it is already running.
  If the IDE requires approval to start Docker or access localhost, request it for
  the Humbler command. If approval is unavailable, report that scans could not run.
- Use \`humbler check --include <workspace-relative-path>\` for focused feedback after an edit.
  Repeat the flag to include more paths. Terraform files select their configured scan root.
- Save the run ID from the JSON response and keep working. Use \`humbler status <run-id>\`
  when you need the result. Poll at reasonable intervals if a check is still running.
- Before handoff, run \`humbler check\` without includes against the final saved files.
  A focused pass does not satisfy the full gate. Run the relevant behaviour tests as well.
- Report unresolved findings and incomplete scans. Propose any policy changes separately.
  If the sandbox blocks localhost, request approval for the Humbler command if available.
  If the scanner has stopped, rerun \`humbler start\` and retry.
- If you ran this help with npx, use the same command prefix for scans and reviews.

## Optional Strands review

- Run a Strands review only when the developer asks for it. Save the JSON from a
  completed scan or live status response, then run:
  \`npx northxlabs/humbler review report.json --context feature-spec.md --context app/intake.js --json\`
- Repeat \`--context PATH\` for source files, requirements, tickets, or team guidelines.
  Supply up to four UTF-8 text files, with a combined limit of 12 KiB.
- Ollama runs locally by default. Use \`--provider openai\` only when the developer
  opts in to sending the report and supplied context to OpenAI.
- Use the review to identify what still needs testing or human judgment.
`;

function docker(args, env, timeout = 10_000) {
  try {
    return execFileSync('docker', args, {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout,
    }).trim();
  } catch (error) {
    const message = error.code === 'ENOENT' ? 'Docker CLI is required.' : error.stderr?.trim();
    throw new Error(message || 'Docker could not complete the request.');
  }
}

function compose(project, env, args) {
  const composeFile = fileURLToPath(new URL('../compose.yaml', import.meta.url));
  return docker(['compose', '--env-file', '/dev/null', '-f', composeFile, '-p', project, ...args], env, 30_000);
}

function checkPolicy(workspace) {
  const primary = '.humbler.json';
  const legacy = 'assurance.json';
  const name = lstatSync(join(workspace, primary), { throwIfNoEntry: false })
    ? primary : legacy;
  const path = join(workspace, name);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) throw new Error('No .humbler.json found. Run npx northxlabs/humbler init from the checkout to set up a starter policy.');
  if (!entry.isFile()) throw new Error(`The checkout’s ${name} policy must be a regular file.`);
  const content = readFileSync(path, 'utf8');
  let policy;
  try {
    policy = JSON.parse(content);
  } catch {
    throw new Error(`Fix invalid JSON in the checkout’s ${name} before starting Humbler.`);
  }
  const scanners = ['semgrep', 'checkov'].filter(scanner => Object.hasOwn(policy ?? {}, scanner));
  if (policy?.schema_version !== 1 || !scanners.length ||
      scanners.some(scanner => !policy[scanner] || typeof policy[scanner] !== 'object' || Array.isArray(policy[scanner]))) {
    throw new Error(`Configure schema_version 1 and a semgrep section, a checkov section, or both in ${name}.`);
  }
}

function checkDocker(env) {
  try {
    docker(['compose', 'version', '--short'], env);
  } catch (error) {
    throw new Error(`Docker Compose is required. ${error.message}`);
  }
  try {
    docker(['version', '--format', '{{.Server.Version}}'], env);
  } catch (error) {
    if (/permission denied|operation not permitted/i.test(error.message)) {
      throw new Error('This shell was denied access to Docker. Use your IDE’s approval flow for humbler start.');
    }
    throw new Error(`Docker Engine is unavailable. Start Docker Desktop or your local engine. ${error.message}`);
  }
}

function loadConnection(config) {
  try {
    return JSON.parse(readFileSync(config, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function saveConnection(config, connection) {
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  const temporary = `${config}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(connection), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, config);
}

function readOrCreateToken(tokenFile) {
  if (!statSync(tokenFile, { throwIfNoEntry: false })) {
    const temporary = `${tokenFile}.${randomUUID()}`;
    writeFileSync(temporary, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    try {
      linkSync(temporary, tokenFile);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      unlinkSync(temporary);
    }
  }
  return readFileSync(tokenFile, 'utf8').trim();
}

async function waitForConnection(findConnection) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const connection = findConnection();
      if (connection) {
        await request(connection, '/runs');
        return connection;
      }
    } catch (error) {
      if (attempt === 19 || error.cause?.code === 'EPERM' || error.cause?.code === 'EACCES') throw error;
    }
    if (attempt < 19) await delay(250);
  }
  throw new Error('The scanner did not register a connection.');
}

function describeConnection(workspace, connection) {
  console.log(JSON.stringify({
    workspace, dashboard: `http://127.0.0.1:${connection.port}/`, token_file: connection.tokenFile,
  }));
}

async function manageScanner(command, workspace, key, config, requestedVersions) {
  const subpath = relative(workspace, config);
  if (!isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith('../')) {
    throw new Error('Keep the scanner config directory outside the mounted checkout.');
  }
  const project = `humbler-${key.slice(0, 20)}`;
  const tokenFile = join(dirname(config), `${key}.token`);
  const env = {
    ...process.env,
    ASSURANCE_WORKSPACE: workspace,
    ASSURANCE_PORT: '0',
    ASSURANCE_PROJECT_ID: basename(workspace).replace(/[^a-zA-Z0-9_.:-]/g, '-').slice(0, 128) || 'checkout',
    ASSURANCE_CHECKOUT_ID: key.slice(0, 20),
    ASSURANCE_POLICY: '',
  };

  if (command === 'stop') {
    const connection = loadConnection(config);
    if (connection?.project !== project) throw new Error('This checkout has no launcher-managed scanner.');
    compose(project, { ...env, ASSURANCE_TOKEN: readFileSync(tokenFile, 'utf8').trim() }, ['stop', 'scan-api', 'scan-worker']);
    console.log(JSON.stringify({ workspace, stopped: true }));
    return;
  }

  checkPolicy(workspace);
  const existing = loadConnection(config);
  const explicit = Object.values(requestedVersions).some(version => version !== undefined);
  const versions = explicit ? requestedVersions : existing?.versions;
  const build = scannerBuild(versions);
  const { image } = build;
  if (existing && (existing.project !== project || existing.image === image || explicit)) {
    let ready = false;
    try {
      await request(existing, '/runs');
      ready = true;
    } catch (error) {
      if (existing.project !== project) throw error;
    }
    if (ready) {
      if (explicit && existing.image !== image) {
        throw new Error(existing.project === project
          ? 'This checkout already has a scanner with different settings. Stop it before changing versions.'
          : 'This checkout uses a manually started scanner. Set its versions when starting that instance.');
      }
      describeConnection(workspace, existing);
      return;
    }
  }
  checkDocker(env);
  env.ASSURANCE_IMAGE = image;
  ensureScannerImage(build, env);
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  env.ASSURANCE_TOKEN = readOrCreateToken(tokenFile);
  try {
    compose(project, env, ['up', '-d', '--no-build', '--pull', 'never', 'scan-api']);
  } catch (error) {
    // A different launcher can win the Docker container name race for this project.
    if (!error.message.includes('Conflict. The container name')) throw error;
    const connection = await waitForConnection(() => {
      const candidate = loadConnection(config);
      return candidate?.project === project && candidate.image === image ? candidate : null;
    }).catch(() => { throw error; });
    describeConnection(workspace, connection);
    return;
  }
  const mapping = compose(project, env, ['port', 'scan-api', '8080']);
  const address = /^127\.0\.0\.1:(\d+)$/.exec(mapping);
  if (!address) throw new Error('Docker did not assign a loopback port for the scanner.');
  const connection = { project, image, port: Number(address[1]), tokenFile, versions };
  await waitForConnection(() => connection);
  saveConnection(config, connection);
  describeConnection(workspace, connection);
}

function workspaceRoot(path) {
  const root = path ?? execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trimEnd();
  const resolved = realpathSync(root);
  if (!statSync(resolved).isDirectory()) throw new Error('Expected a directory.');
  return resolved;
}

async function request(connection, path, payload, requestKey) {
  const { port, tokenFile } = connection;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Provide a valid local API port.');
  }
  const tokenInfo = statSync(tokenFile);
  if (!tokenInfo.isFile() || (tokenInfo.mode & 0o077) !== 0) {
    throw new Error('The token file must be private to your user. Set its permissions to 600.');
  }
  const token = readFileSync(tokenFile, 'utf8').trim();
  if (!/^[!-~]{24,}$/.test(token)) throw new Error('The token file contains an invalid token.');

  const headers = { Authorization: `Bearer ${token}` };
  if (payload) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = requestKey ?? randomUUID();
  }
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers,
    method: payload ? 'POST' : 'GET',
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  }).catch(error => {
    if (error.cause?.code === 'EPERM' || error.cause?.code === 'EACCES') {
      throw new Error(`This shell was denied access to the local scan API on port ${port}. Use your IDE's approval flow for the Humbler command.`, { cause: error.cause });
    }
    if (error.cause?.code === 'ECONNREFUSED') {
      throw new Error(`No scanner is listening on localhost port ${port}. Run humbler start for this checkout.`);
    }
    throw new Error(`Could not connect to the local scan API on port ${port}.`);
  });
  if (response.status === 401) throw new Error('The local scan API rejected the saved token.');
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `The scan API returned HTTP ${response.status}.`);
  return result;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' || command === '-h' || !command) {
    console.log(help);
    return;
  }
  if (command === '--agent-help') {
    console.log(agentHelp.trim());
    return;
  }
  const managesInstance = command === 'start' || command === 'stop';
  const options = { workspace: { type: 'string' }, help: { type: 'boolean', short: 'h' } };
  if (command === 'start') {
    options['semgrep-version'] = { type: 'string' };
    options['checkov-version'] = { type: 'string' };
  } else if (command === 'connect') {
    options.port = { type: 'string' };
    options['token-file'] = { type: 'string' };
  } else if (command === 'check') {
    options.session = { type: 'string' };
    options.include = { type: 'string', multiple: true };
    options['request-key'] = { type: 'string' };
  } else if (command !== 'status' && !managesInstance) {
    throw new Error('Use assurance start, stop, connect, check, or status. See assurance --help.');
  }
  const { positionals, values } = parseArgs({ args, options, allowPositionals: command === 'status' || managesInstance });
  if (values.help) {
    console.log(help);
    return;
  }
  const [runId] = positionals;
  if (command === 'status' && (positionals.length !== 1 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(runId))) {
    throw new Error('Provide one run ID from assurance check.');
  }

  if (managesInstance && (positionals.length > 1 || (positionals.length && values.workspace))) {
    throw new Error('Provide one checkout path.');
  }
  let workspace;
  try {
    workspace = workspaceRoot(values.workspace ?? (managesInstance ? positionals[0] : undefined));
  } catch {
    throw new Error('Open a Git checkout or pass --workspace with the mounted folder.');
  }
  const key = createHash('sha256').update(workspace).digest('hex');
  const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'agent-assurance', 'workspaces', `${key}.json`);

  if (managesInstance) {
    await manageScanner(command, workspace, key, config, {
      semgrep: values['semgrep-version'], checkov: values['checkov-version'],
    });
    return;
  }
  if (command === 'connect') {
    if (!values['token-file']) throw new Error('Provide --token-file with your existing local API token file.');
    const connection = { port: Number(values.port), tokenFile: realpathSync(values['token-file']) };
    await request(connection, '/runs');
    saveConnection(config, connection);
    describeConnection(workspace, connection);
    return;
  }

  const connection = loadConnection(config);
  if (!connection) throw new Error('No scanner connection for this checkout. Run assurance start first.');
  const payload = {};
  if (values.session !== undefined) payload.session_id = values.session;
  if (values.include !== undefined) payload.include = values.include;
  const result = command === 'check'
    ? await request(connection, '/runs', payload, values['request-key'])
    : await request(connection, `/runs/${runId}`);
  console.log(JSON.stringify(result));
}

main().catch(error => {
  console.error(`assurance: ${error.message}`);
  process.exitCode = 2;
});
