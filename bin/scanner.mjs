#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { parseArgs } from 'node:util';

import { ensureScannerImage, scannerBuild } from './image.mjs';

const developmentImage = 'northx-agent-assurance:dev';

function help() {
  console.log(`Usage: scanner [path] [options]

Scan a checkout with the agent-assurance Docker image. The path defaults to
the current directory. The source is mounted read-only, JSON goes to stdout,
and the readable summary goes to stderr.

  --image <ref>           Use a specific Humbler-compatible Docker image
  --semgrep-version <v>  Build with an exact Semgrep version
  --checkov-version <v>  Build with an exact Checkov version
  --policy <path>         Policy relative to the checkout (default: .humbler.json)
  --environment <mode>   Report context: local or ci (default: local)
  -h, --help             Show this help`);
}

function mount(workspace) {
  return ['type=bind', `src=${workspace}`, 'dst=/workspace', 'readonly']
    .map((field) => /[",\r\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field)
    .join(',');
}

function scan() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      image: { type: 'string' },
      'semgrep-version': { type: 'string' },
      'checkov-version': { type: 'string' },
      policy: { type: 'string' },
      environment: { type: 'string', default: 'local' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    help();
    return;
  }
  if (positionals.length > 1) {
    throw new Error('Provide one checkout path. See scanner --help.');
  }
  if (!['local', 'ci'].includes(values.environment)) {
    throw new Error('Environment must be local or ci.');
  }
  if (values.image !== undefined && (!values.image || values.image.startsWith('-') || /\s/.test(values.image))) {
    throw new Error('Provide a valid Docker image reference.');
  }
  const path = positionals[0] ?? '.';
  let workspace;
  try {
    workspace = realpathSync(path);
    if (!statSync(workspace).isDirectory()) {
      throw new Error();
    }
  } catch {
    throw new Error(`Checkout is not a readable directory: ${path}`);
  }

  const versions = { semgrep: values['semgrep-version'], checkov: values['checkov-version'] };
  if (values.image !== undefined && (versions.semgrep !== undefined || versions.checkov !== undefined)) {
    throw new Error('Choose either --image or scanner version options.');
  }
  const build = values.image === undefined ? scannerBuild(versions) : null;
  if (build) ensureScannerImage(build);
  const image = values.image ?? build.image;

  const args = [
    'run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp',
    '--mount', mount(workspace),
  ];
  if (values.image === undefined || image === developmentImage) args.push('--pull=never');
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid > 0 && gid !== undefined) {
    args.push('--user', `${uid}:${gid}`);
  }
  args.push(
    image, '--workspace', '/workspace', '--report', '-',
    '--environment', values.environment,
  );
  if (values.policy !== undefined) args.push('--policy', values.policy);

  const docker = spawn('docker', args, { stdio: ['ignore', 'inherit', 'inherit'] });
  docker.once('error', (error) => {
    console.error(error.code === 'ENOENT'
      ? 'scanner: Docker CLI not found. Install Docker and start its local engine.'
      : `scanner: could not start Docker: ${error.message}`);
    process.exitCode = 2;
  });
  docker.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 2);
  });
}

try {
  scan();
} catch (error) {
  console.error(`scanner: ${error.message}`);
  process.exitCode = 2;
}
