// `call-category.mjs` had no test file of its own, and infrastructure commands
// were not covered by anything else. A shell line holding one program no rule
// knew came back `category: null` — the "a real program no rule places" case
// that is handed to Jev — so `terraform apply` and `kubectl apply` showed as
// plain "Bash" in the Tool column while `cat` and `rm` were placed by rule.
//
// These tests pin the placement, and pin the read/write split that makes the
// placement worth having: a plan or a list looks, an apply changes something.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callCategory } from '../proxy/call-category.mjs';

const categoryOf = (command) => callCategory('Bash', { command })?.category ?? null;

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
