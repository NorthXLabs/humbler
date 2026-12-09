import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceRoot = fileURLToPath(new URL('..', import.meta.url));

export function scannerBuild(versions = {}) {
  const dockerfile = readFileSync(join(sourceRoot, 'Dockerfile'), 'utf8');
  const buildArgs = [];
  for (const [scanner, variable] of [['semgrep', 'SEMGREP_VERSION'], ['checkov', 'CHECKOV_VERSION']]) {
    const version = versions[scanner];
    if (version === undefined) continue;
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new Error(`--${scanner}-version must be an exact version in X.Y.Z format.`);
    }
    if (!dockerfile.split('\n').includes(`ARG ${variable}=${version}`)) {
      buildArgs.push('--build-arg', `${variable}=${version}`);
    }
  }
  const dashboard = readdirSync(join(sourceRoot, 'dashboard'), { withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => `dashboard/${entry.name}`).sort();
  const files = ['.dockerignore', 'Dockerfile', 'runner.py', 'service.py', 'assets/humbler-header.png', ...dashboard];
  const hash = createHash('sha256');
  for (const name of files) {
    const digest = createHash('sha256').update(readFileSync(join(sourceRoot, name))).digest('hex');
    hash.update(`${name}\0${digest}\n`);
  }
  hash.update(JSON.stringify(buildArgs));
  return { image: `northx-humbler:local-${hash.digest('hex').slice(0, 20)}`, buildArgs };
}

export function ensureScannerImage({ image, buildArgs }, env = process.env) {
  const inspected = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
    env, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000,
  });
  if (inspected.status === 0) return;
  if (inspected.error?.code === 'ENOENT') throw new Error('Docker CLI is required.');
  if (!/no such image|no such object/i.test(inspected.stderr ?? '')) {
    throw new Error(inspected.stderr?.trim() || 'Could not check the local Docker image.');
  }

  console.error(`Building Humbler locally as ${image}.`);
  const build = spawnSync('docker', ['build', '--tag', image, ...buildArgs, sourceRoot], {
    env, stdio: ['ignore', 2, 2], timeout: 12 * 60_000,
  });
  if (build.status !== 0) {
    throw new Error('Docker could not build the Humbler image. See the build output above.');
  }
}
