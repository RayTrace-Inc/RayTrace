import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('env-profile create sends parsed values without inline comments', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-env-comments-'));
  const source = join(dir, 'fixture.env');
  writeFileSync(source, 'API_KEY=demo123 # old key\nGREETING="hello # world" # note\n');
  let posted;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    posted = JSON.parse(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({name:'fixture',id:'envp-test',key_count:2}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
    const child = spawn(process.execPath, [cli, 'env-profile', 'create', 'fixture', '--from-file', source], {
      env:{ ...process.env, RAYTRACE_HOME:dir, RAYTRACE_API_URL:`http://127.0.0.1:${server.address().port}`, RAYTRACE_API_KEY:'fixture-key', RAYTRACE_NO_UPDATE_CHECK:'1' },
      stdio:['ignore','pipe','pipe'],
    });
    let output = ''; child.stdout.on('data', (chunk) => { output += chunk; }); child.stderr.on('data', (chunk) => { output += chunk; });
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0, output);
    assert.deepEqual(posted.variables, { API_KEY:'demo123', GREETING:'hello # world' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, {recursive:true, force:true});
  }
});
