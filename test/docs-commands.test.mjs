import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
const reference = readFileSync(new URL('../docs/commands.md', import.meta.url), 'utf8')
  .replace(/\\\n\s*/g, ' ').replaceAll('\\|', '|');
const examples = [...reference.matchAll(/(?:^|`)raytrace ([^`\n]+)/gm)].map(m => m[1]);
const flags = s => s.match(/--[a-z][a-z-]*/g) || [];

// Check each command's own signatures, so a flag on another command can't mask a gap.
test('the command reference covers CLI help, including wrapped options and aliases', () => {
  const help = execFileSync(process.execPath, [cli, 'help'], {
    encoding: 'utf8', env: { ...process.env, RAYTRACE_NO_UPDATE_CHECK: '1' },
  }).replace(/\n {6}(?=\[)/g, ' ');
  const missing = [];
  const commands = new Set();
  function check(command, options) {
    commands.add(command);
    const matches = examples.filter(s => s === command || s.startsWith(command + ' '));
    if (!matches.length) missing.push(command);
    else for (const option of options) {
      if (!matches.some(s => flags(s).includes(option))) missing.push(command + ' ' + option);
    }
  }
  for (const [, line] of help.matchAll(/^  raytrace (.+)$/gm)) {
    const usage = line.split(/\s{2,}/)[0];
    const [name, sub] = usage.split(' ');
    if (name === 'start') {
      for (const action of usage.split(' | ')) check(action, []);
    } else if (sub && /^[a-z]/.test(sub)) {
      for (const action of sub.split('|')) check(name + ' ' + action, flags(usage));
    } else {
      check(name, flags(usage));
    }
  }
  assert.ok(commands.size >= 50, 'unexpected CLI help format');
  assert.deepEqual(missing, []);
});

// Some accepted spellings are only present in the parser or detailed usage errors.
test('additional supported command forms have reference entries', () => {
  for (const command of ['help', '--help', '-h', 'code', 'sandbox shell', 'share list', 'share revoke',
    'share -l', 'hook', 'export --dataset', 'share --list', 'share --revoke']) {
    assert.ok(examples.some(s => s === command || s.startsWith(command + ' ')), command);
  }
  for (const [command, option] of [['export --dataset', '--agent'], ['share <trace-id>', '--sandbox'],
    ['master rollback', '--version'], ['sandbox shell', '--agent']]) {
    assert.ok(examples.some(s => s.startsWith(command + ' ') && flags(s).includes(option)), command + ' ' + option);
  }
});

// Include options accepted by parseArgs even when the shorter help text omits them.
test('the reference mentions every long option declared in the CLI parser', () => {
  const source = readFileSync(cli, 'utf8');
  const declared = new Set([...source.matchAll(/'?([a-z][a-z-]*)'?:\s*\{\s*type:\s*'(?:string|boolean)'/g)]
    .map(match => '--' + match[1]));
  assert.ok(declared.size > 40, 'unexpected parser option format');
  const documented = new Set(flags(reference));
  assert.deepEqual([...declared].filter(option => !documented.has(option)), []);
});
