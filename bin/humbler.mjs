#!/usr/bin/env node

const liveCommands = new Set(['start', 'stop', 'connect', 'check', 'status', '--agent-help', '--help', '-h']);
if (process.argv[2] === 'review') {
  await import('./review.mjs');
} else if (process.argv[2] === 'init') {
  await import('./init.mjs');
} else if (liveCommands.has(process.argv[2])) {
  await import('./assurance.mjs');
} else {
  await import('./scanner.mjs');
}
