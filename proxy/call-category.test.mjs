import test from 'node:test';
import assert from 'node:assert/strict';

import { callCategory, shellCategory } from './call-category.mjs';

/** The category a shell command is given, or null when none is placed. */
const categoryOf = (command) => callCategory('Bash', { command })?.category ?? null;

test('plain > writes and >> appends', () => {
  assert.equal(shellCategory('echo hi > a.txt'), 'write');
  assert.equal(shellCategory('echo hi >> a.txt'), 'edit');
});

test('&> and &>> redirect stdout+stderr to a file, so they write and append too', () => {
  // These used to fall through to `run`: the redirect regex excluded a `>`
  // preceded by `&`, so the file write was never recognized.
  assert.equal(shellCategory('echo hi &> a.txt'), 'write');
  assert.equal(shellCategory('echo hi &>> a.txt'), 'edit');
  assert.equal(shellCategory('npm run build &> build.log'), 'write');
});

test('descriptor duplication and /dev targets are not file writes', () => {
  assert.equal(shellCategory('ls &> /dev/null'), 'search');
  assert.equal(shellCategory('foo 2>&1'), null);
  assert.equal(shellCategory('cat x >&2'), 'read');
});

test("npm's own verbs are placed instead of going to Jev", () => {
  // These were all VAGUE -> `category: null`, so the line went to Jev and the
  // dashboard's Tool column showed a bare "Bash".
  for (const sub of ['audit', 'ls', 'outdated', 'view', 'info', 'why', 'doctor']) {
    assert.equal(callCategory('Bash', { command: `npm ${sub}` }).category, 'read', `npm ${sub}`);
  }
  for (const sub of ['publish', 'unpublish', 'deprecate', 'init', 'version']) {
    assert.equal(callCategory('Bash', { command: `npm ${sub}` }).category, 'write', `npm ${sub}`);
  }
  // Arguments do not change the verb.
  assert.equal(callCategory('Bash', { command: 'npm ls --depth=0' }).category, 'read');
  assert.equal(callCategory('Bash', { command: 'npm audit --json' }).category, 'read');
});

test('the package-manager behaviour that already worked is unchanged', () => {
  assert.equal(callCategory('Bash', { command: 'npm test' }).category, 'test');
  assert.equal(callCategory('Bash', { command: 'npm run build' }).category, 'build');
  assert.equal(callCategory('Bash', { command: 'npm install' }).category, 'build');
  assert.equal(callCategory('Bash', { command: 'npm ci' }).category, 'build');
  assert.equal(callCategory('Bash', { command: 'yarn build' }).category, 'build');
  // A script run through npm still takes the script's own category.
  assert.equal(callCategory('Bash', { command: 'npm run lint' }).category, 'test');
});

test('npm decides config, cache and pkg by the noun after them', () => {
  // `npm config set registry ...` edits the user's ~/.npmrc. Deciding from
  // `config` alone reported it as a read.
  assert.equal(categoryOf('npm config set registry https://registry.npmjs.org'), 'write');
  assert.equal(categoryOf('npm config delete some-key'), 'write');
  assert.equal(categoryOf('npm config edit'), 'write');
  assert.equal(categoryOf('npm cache clean --force'), 'write');
  assert.equal(categoryOf('npm pkg set name=example'), 'write');
  // Reading is still reading.
  assert.equal(categoryOf('npm config get registry'), 'read');
  assert.equal(categoryOf('npm config list'), 'read');
});

test('npm pack writes: it builds a tarball in the working directory', () => {
  assert.equal(categoryOf('npm pack'), 'write');
  assert.equal(categoryOf('npm pack --dry-run'), 'write');
});

test("npm's verbs are not applied to yarn, pnpm or bun", () => {
  // Those three run a package script named without `run`, so `yarn version`
  // runs the project's version script. Applying npm's vocabulary to them made
  // `yarn version` read as a publish.
  for (const command of ['yarn version', 'yarn docs', 'pnpm search', 'bun search', 'yarn publish']) {
    assert.notEqual(categoryOf(command), 'write', `${command} was treated as an npm verb`);
  }
});

test('npm audit fix repairs the tree, so it builds; a bare audit reads', () => {
  // `audit` was in the read list, so `npm audit fix` — which rewrites
  // package-lock.json and node_modules — reported as a read. It is decided by
  // the word after it, like `config`.
  assert.equal(categoryOf('npm audit'), 'read');
  assert.equal(categoryOf('npm audit --json'), 'read');
  assert.equal(categoryOf('npm audit fix'), 'build');
  assert.equal(categoryOf('npm audit fix --force'), 'build');
});

test('infrastructure commands are placed instead of left to Jev', () => {
  // The bug: every one of these was `null`.
  for (const command of [
    'terraform plan', 'terraform apply', 'terraform init',
    'kubectl apply -f deploy.yaml', 'kubectl get pods',
    'helm install release chart', 'aws s3 ls', 'gcloud auth login',
    'ansible-playbook site.yml', 'pulumi up',
  ]) {
    assert.notEqual(categoryOf(command), null, `${command} was left unplaced`);
  }
});

test('a plan or a list reads, an apply or a deploy writes', () => {
  // The distinction a reviewer acts on: one of these changes production.
  assert.equal(categoryOf('terraform plan'), 'read');
  assert.equal(categoryOf('terraform apply'), 'write');
  assert.equal(categoryOf('kubectl get pods'), 'read');
  assert.equal(categoryOf('kubectl describe pod web'), 'read');
  assert.equal(categoryOf('kubectl logs web'), 'read');
  assert.equal(categoryOf('kubectl apply -f deploy.yaml'), 'write');
  assert.equal(categoryOf('kubectl delete pod web'), 'write');
  assert.equal(categoryOf('helm install release chart'), 'write');
});

test('deploy CLIs write, and a bare invocation only runs', () => {
  for (const command of ['vercel deploy', 'netlify deploy --prod', 'wrangler deploy', 'fly deploy']) {
    assert.equal(categoryOf(command), 'write', command);
  }
  // Nothing to deploy: the tool's own prompt, not a change.
  assert.equal(categoryOf('vercel'), 'run');
});

test('an infrastructure verb this file does not name falls back to run, never null', () => {
  // A provider's own subcommands come and go; an unnamed one must still be
  // placed, because `null` is what put the line to Jev in the first place.
  for (const command of ['aws s3 sync . s3://bucket', 'gcloud auth login', 'az group list', 'terraform init', 'pulumi up']) {
    assert.equal(categoryOf(command), 'run', command);
  }
});

test('the commands that already worked are unchanged', () => {
  // A guard against this rule swallowing what the earlier rules placed.
  assert.equal(categoryOf('npm test'), 'test');
  assert.equal(categoryOf('npm run build'), 'build');
  assert.equal(categoryOf('git status'), 'git');
  assert.equal(categoryOf('rm -rf node_modules'), 'delete');
  assert.equal(categoryOf('cat package.json'), 'read');
  assert.equal(categoryOf('grep -r TODO src'), 'search');
  assert.equal(categoryOf('curl https://example.com'), 'web');
  assert.equal(categoryOf('node app.mjs'), 'run');
  assert.equal(categoryOf('cargo test'), 'test');
});

test('a line of several parts still takes its most consequential one', () => {
  // `delete` outranks everything, and an edit outranks a read.
  assert.equal(categoryOf('cd app && terraform plan && rm -rf .terraform'), 'delete');
  assert.equal(categoryOf('terraform plan && terraform apply'), 'write');
  assert.equal(categoryOf('kubectl get pods && kubectl apply -f x.yaml'), 'write');
});

test('the infra rule does not disturb what the earlier rules already placed', () => {
  // Every one of these is answered before the new rule is reached. Pinned
  // because a set added in the wrong place would swallow them: a quiet line
  // is still `run` rather than being re-read as an infra invocation.
  assert.equal(categoryOf('cd /app'), 'run');
  assert.equal(categoryOf('pwd'), 'run');
  assert.equal(categoryOf('echo hello'), 'run');
  assert.equal(categoryOf('sleep 1'), 'run');
});
