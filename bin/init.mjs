import { linkSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { clearScreenDown, emitKeypressEvents, moveCursor } from 'node:readline';
import { parseArgs } from 'node:util';

const templates = new Map([
  ['javascript', 'JavaScript'],
  ['terraform', 'Terraform'],
  ['both', 'JavaScript and Terraform'],
]);
const policyName = '.humbler.json';
const rulesName = 'semgrep-rules.json';
const rule = {
  id: 'avoid-logging-environment-values',
  languages: ['javascript'],
  severity: 'WARNING',
  message: 'Avoid logging environment variable values. Log a safe status instead.',
  'pattern-either': [
    { pattern: 'console.log(process.env[$KEY], ...)' },
    { pattern: 'console.log(process.env.$KEY, ...)' },
  ],
};

function selectOption(question, options) {
  const input = process.stdin;
  const output = process.stdout;
  const wasRaw = input.isRaw;
  let selected = 0;
  const render = () => {
    options.forEach(([, label], index) => {
      output.write(`${index === selected ? '❯' : ' '} ${label}\n`);
    });
  };

  emitKeypressEvents(input);
  input.setRawMode(true);
  return new Promise(resolve => {
    function finish(value) {
      input.off('end', onEnd);
      input.off('keypress', onKey);
      input.setRawMode(wasRaw);
      input.pause();
      resolve(value);
    }
    function onEnd() {
      finish(null);
    }
    function onKey(_, key) {
      if (!key) return;
      if (key.name === 'escape' || (key.ctrl && ['c', 'd'].includes(key.name))) {
        finish(null);
      } else if (key.name === 'return' || key.name === 'enter') {
        finish(options[selected][0]);
      } else if (key.name === 'up' || key.name === 'down') {
        const shift = key.name === 'up' ? -1 : 1;
        selected = (selected + shift + options.length) % options.length;
        moveCursor(output, 0, -options.length);
        clearScreenDown(output);
        render();
      }
    }
    input.once('end', onEnd);
    input.on('keypress', onKey);
    input.resume();
    output.write(`${question}  (↑/↓ to move, Enter to select, Esc to cancel)\n`);
    render();
  });
}

function scanRoot(workspace, requestedRoot, defaultRoot) {
  const root = requestedRoot ?? (lstatSync(join(workspace, defaultRoot), { throwIfNoEntry: false })?.isDirectory()
    ? defaultRoot : '.');
  const parts = root.split('/');
  if (!root || isAbsolute(root) || parts.includes('..') || /[\\\x00-\x1f\x7f]/.test(root)) {
    throw new Error('Scan roots must be checkout-relative directories.');
  }
  let path = workspace;
  for (const part of parts) {
    path = join(path, part);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Scan root must exist and contain no symlinks: ${root}`);
    }
  }
  return root;
}

function plan(workspace, template, options) {
  const policy = { schema_version: 1 };
  const files = new Map();
  if (template === 'javascript' || template === 'both') {
    policy.semgrep = { root: scanRoot(workspace, options['app-root'], 'app'), extensions: ['.js', '.mjs', '.cjs'], rules: rulesName };
    files.set(rulesName, { rules: [rule] });
  } else if (options['app-root'] !== undefined) {
    throw new Error('--app-root requires the javascript or both template.');
  }
  if (template === 'terraform' || template === 'both') {
    policy.checkov = { root: scanRoot(workspace, options['infra-root'], 'infra'), rules: ['CKV_AWS_21'] };
  } else if (options['infra-root'] !== undefined) {
    throw new Error('--infra-root requires the terraform or both template.');
  }
  files.set(policyName, policy);
  return new Map([...files].map(([name, value]) => [name, JSON.stringify(value, null, 2) + '\n']));
}

function checkAvailable(workspace, files) {
  for (const filename of ['assurance.json', ...files.keys()]) {
    if (lstatSync(join(workspace, filename), { throwIfNoEntry: false })) {
      throw new Error(`${filename} already exists. Review the existing configuration before making changes.`);
    }
  }
}

function writePlan(workspace, files) {
  checkAvailable(workspace, files);
  const staging = mkdtempSync(join(workspace, '.humbler-init-'));
  let linkedRules = false;
  try {
    for (const [name, content] of files) writeFileSync(join(staging, name), content, { flag: 'wx' });
    for (const name of files.keys()) {
      linkSync(join(staging, name), join(workspace, name));
      if (name === rulesName) linkedRules = true;
    }
  } catch (error) {
    if (linkedRules) unlinkSync(join(workspace, rulesName));
    if (error.code === 'EEXIST') throw new Error('A configuration file appeared during setup. Review it before retrying.');
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function init() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(3),
    allowPositionals: true,
    options: {
      template: { type: 'string' },
      'app-root': { type: 'string' },
      'infra-root': { type: 'string' },
      'dry-run': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('Usage: humbler init [path] [--template javascript|terraform|both] [--app-root path] [--infra-root path] [--dry-run | --yes]');
    return;
  }
  if (positionals.length > 1) throw new Error('Provide one checkout path. See humbler init --help.');
  if (values.yes && values['dry-run']) throw new Error('Choose --dry-run or --yes.');
  if (values.template !== undefined && !templates.has(values.template)) {
    throw new Error('Choose --template javascript, terraform or both.');
  }
  const interactive = !values.yes && !values['dry-run'] && process.stdin.isTTY && process.stdout.isTTY;
  if (!interactive && (!values.template || (!values.yes && !values['dry-run']))) {
    throw new Error('Noninteractive setup requires --template and either --dry-run to preview or --yes to write.');
  }
  const workspace = realpathSync(positionals[0] ?? '.');
  if (!statSync(workspace).isDirectory()) throw new Error('Provide a checkout directory.');
  checkAvailable(workspace, new Map([[policyName, '']]));

  const template = values.template ?? await selectOption('What do you want to scan?', [...templates]);
  if (template === null) {
    console.log('Setup cancelled.');
    return;
  }
  const files = plan(workspace, template, values);
  checkAvailable(workspace, files);
  for (const [filename, content] of files) console.log(`${filename}\n${content}`);
  if (values['dry-run']) return;

  if (interactive && await selectOption('Create these files?', [
    ['cancel', 'Cancel'],
    ['create', 'Create starter configuration'],
  ]) !== 'create') {
    console.log('Setup cancelled.');
    return;
  }
  writePlan(workspace, files);
  console.log('Starter configuration created. Run npx northxlabs/humbler . from the configured directory to scan.');
}

init().catch(error => {
  console.error(`humbler init: ${error.message}`);
  process.exitCode = 2;
});
