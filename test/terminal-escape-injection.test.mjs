import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { safeOneLine, visibleControls } from '../src/text-safe.mjs';

const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
const ESC = '\x1b';
// What a prompt, a file the agent read or a model reply can carry: set the
// window title, write the clipboard (OSC 52), clear the screen, recolour, and
// a link whose text is not its target (OSC 8).
const TITLE = `${ESC}]0;HIJACKED\x07`;
const CLIPBOARD = `${ESC}]52;c;ZWNobyBwd25lZA==\x07`;
const CLEAR = `${ESC}[2J${ESC}[31m`;
const LINK = `${ESC}]8;;https://evil.example\x07click here${ESC}]8;;\x07`;

test('visibleControls shows control characters as text and keeps line breaks', () => {
  assert.equal(visibleControls(`a${TITLE}b`), 'a\\x1b]0;HIJACKED\\x07b');
  assert.equal(visibleControls('one\ntwo\tthree\r\nfour'), 'one\ntwo\tthree\r\nfour');
  // A lone carriage return can overwrite what was printed before it.
  assert.equal(visibleControls('rm -rf build\rls'), 'rm -rf build\\x0dls');
  // DEL and the 8-bit C1 introducers (CSI is U+009B) too.
  assert.equal(visibleControls('a\x7fb\u009b2Jc\u0000d'), 'a\\x7fb\\x9b2Jc\\x00d');
  // Ordinary text, including non-ASCII, is untouched.
  assert.equal(visibleControls('café 🚀 – ok'), 'café 🚀 – ok');
  assert.equal(visibleControls(null), '');
});

test('safeOneLine never returns a control character', () => {
  const line = safeOneLine(`fix the build${TITLE}${CLIPBOARD}${CLEAR}red`, 200);
  assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f]/);
  assert.match(line, /\\x1b\]52;c;/);
});

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-escape-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = openEvidenceStore(join(home, 'evidence.db'), { redaction: { enabled: false } });
  const exchange = (id, input, output, second) => ({
    event_type: 'model.exchange', span_id: id, trace_id: id, session_id: 'sess_escape',
    session_started_at: '2026-12-12T00:00:00Z', provider: 'openrouter', route: '/v1/responses', method: 'POST',
    timestamp: `2026-12-12T00:00:0${second}Z`, completed_at: `2026-12-12T00:00:0${second + 1}Z`,
    request: { headers: {}, bytes: 10, sha256: `req${id}`, payload: { model: `demo${TITLE}`, input } },
    response: { status: 200, headers: {}, bytes: 10, sha256: `res${id}`, payload: { output } },
  });
  let turnId;
  try {
    const prompt = { role: 'user', type: 'message', content: `fix the build${TITLE}${CLIPBOARD}${CLEAR}` };
    const call = { type: 'function_call', call_id: 'c0', name: `exec_command${CLEAR}`, arguments: JSON.stringify({ cmd: 'cat README.md' }) };
    const result = { type: 'function_call_output', call_id: 'c0', output: `# readme ${LINK}`, exit_code: 0 };
    store.recordExchange(exchange('ex_esc_1', [prompt], [call], 1));
    store.recordExchange(exchange('ex_esc_2', [prompt, call, result], [{ type: 'message', content: `done${TITLE}` }], 3));
    turnId = store.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('ex_esc_1').turn_id;
  } finally {
    store.close();
  }
  return { home, turnId };
}

const run = (home, args) => {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
};

test('raytrace traces, search and export print recorded escape sequences as text', (t) => {
  const { home, turnId } = makeHome(t);
  for (const args of [['traces'], ['search', 'build'], ['search', 'readme'], ['search', '--signatures'],
    ['export', turnId, '--format', 'markdown'], ['export', turnId, '--format', 'html'], ['export', turnId, '--format', 'otlp']]) {
    const out = run(home, args);
    assert.doesNotMatch(out, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/, `raw control character in: raytrace ${args.join(' ')}`);
  }
  // Still there to read: the evidence is shown, not dropped.
  assert.match(run(home, ['traces']), /fix the build\\x1b\]0;HIJACKED\\x07/);
  assert.match(run(home, ['export', turnId, '--format', 'markdown']), /\\x1b\]8;;https:\/\/evil\.example\\x07click here/);
});

test('the JSON export keeps the exact recorded text', (t) => {
  const { home, turnId } = makeHome(t);
  const out = run(home, ['export', turnId, '--format', 'json']);
  assert.doesNotMatch(out, /\x1b/);
  assert.ok(JSON.stringify(JSON.parse(out)).includes('\\u001b]52;c;ZWNobyBwd25lZA=='));
});
