import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { exportCommand } from '../src/export.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { formatTraceMarkdown } from '../src/export.mjs';
import { escapeHtml, formatTraceHtml, traceTotals } from '../src/export-html.mjs';

const tempDir = mkdtempSync(join(tmpdir(), 'raytrace-export-html-test-'));
const dbFile = join(tempDir, 'evidence.db');
process.env.RAYTRACE_HOME = tempDir;
after(() => rmSync(tempDir, { recursive: true, force: true }));

const NASTY = 'Fix <script>alert("x")</script> & check \'quotes\' <img src=https://evil.example/x.png>';

// A trace shaped like readTraces() returns it, with every section filled in.
function sampleTrace(overrides = {}) {
  return {
    id: 'turn_html_1',
    provider: 'anthropic',
    model: 'claude-sonnet',
    status: 'completed',
    title: NASTY,
    promptRaw: NASTY,
    answer: 'All done. See https://docs.example.com for more.',
    startedAt: '2026-12-03T10:00:00.000Z',
    endedAt: '2026-12-03T10:01:05.000Z',
    requests: [
      { id: 'r1', cost: 0.0125, input_tokens: 100, output_tokens: 40 },
      { id: 'r2', cost: 0.0025, input_tokens: 50, output_tokens: 10 },
    ],
    events: [
      { kind: 'model', title: 'Context assembled', status: 'completed', time: '2026-12-03T10:00:00.000Z', detail: 'claude-sonnet · 1 input items', raw: '{}' },
      { kind: 'test', title: 'Tool call: bash', status: 'completed', time: '2026-12-03T10:00:01.000Z', raw: JSON.stringify({ call_id: 'call_1', arguments: '{"command":"npm test"}' }) },
      { kind: 'test', title: 'Tool result: bash', status: 'failed', time: '2026-12-03T10:00:09.000Z', raw: JSON.stringify({ call_id: 'call_1', output: '1 failing\n</pre><b>still text</b>' }) },
    ],
    callVerifications: [
      { call_id: 'call_1', kind: 'command', proposed: 'npm test', argv: ['npm', 'test'], exit_code: 1, status: 'completed', verified: true, description: 'Run the test suite',
        network: ['registry.npmjs.org:443'],
        snapshot: { changes: [{ path: 'src/app.js', status: 'M', added: 4, removed: 1 }, { path: 'src/new<file>.js', status: 'A', added: 10, removed: 0 }], too_big: ['dist/bundle.js'] } },
      { call_id: 'call_2', kind: 'command', proposed: 'curl https://example.com', argv: null, exit_code: 0, status: 'completed', verified: true, network: ['example.com:443'], snapshot: null },
    ],
    ...overrides,
  };
}

// Anything that would make a browser fetch something: a src/href/action
// attribute, a CSS url() or @import, or a <link>/<script>/<img> element.
// Only real tags and the stylesheet count: captured text is escaped, so a
// prompt that mentions "<img src=...>" appears as &lt;img src=...&gt; and
// can't load anything.
function externalLoads(html) {
  const tags = (html.match(/<[a-zA-Z][^>]*>/g) ?? []).join('\n');
  const css = (html.match(/<style>[\s\S]*?<\/style>/g) ?? []).join('\n');
  const found = [];
  for (const re of [/\s(?:src|href|action|poster|srcset|data|background)\s*=/gi, /<\s*(?:link|script|img|iframe|object|embed|video|audio|source|base|form)\b/gi]) {
    found.push(...(tags.match(re) ?? []));
  }
  for (const re of [/url\s*\(/gi, /@import/gi]) found.push(...(css.match(re) ?? []));
  return found;
}

test('escapeHtml escapes all five special characters', () => {
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(42), '42');
});

test('the HTML report is one well-formed document with nothing to load from outside', () => {
  const html = formatTraceHtml(sampleTrace());
  assert.match(html, /^<!DOCTYPE html>\n<html lang="en">/);
  assert.match(html, /<\/html>\n$/);
  // Every element the report opens, it also closes.
  for (const tag of ['html', 'head', 'body', 'main', 'header', 'footer', 'style', 'table', 'ol', 'ul', 'details', 'pre', 'dl']) {
    const opened = (html.match(new RegExp(`<${tag}[\\s>]`, 'g')) ?? []).length;
    const closed = (html.match(new RegExp(`</${tag}>`, 'g')) ?? []).length;
    assert.equal(opened, closed, `<${tag}> opened ${opened} times but closed ${closed}`);
  }
  // The browser is told not to fetch anything at all.
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
  assert.deepEqual(externalLoads(html), []);
  assert.doesNotMatch(html, /<script/i);
});

test('captured text is shown as text, never as markup', () => {
  const html = formatTraceHtml(sampleTrace());
  assert.ok(!html.includes('<script>alert'), 'the prompt must not become a script tag');
  assert.ok(!html.includes('<img src='), 'the prompt must not become an image');
  assert.ok(!html.includes('<b>still text</b>'), 'tool output must not close the <pre> early');
  assert.match(html, /Fix &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; check &#39;quotes&#39;/);
  assert.match(html, /<code>src\/new&lt;file&gt;\.js<\/code>/);
  // URLs inside captured text survive as plain text, not as links.
  assert.match(html, /See https:\/\/docs\.example\.com for more/);
  assert.deepEqual(externalLoads(html), []);
});

test('the report has the summary, timeline, commands, files and network', () => {
  const html = formatTraceHtml(sampleTrace());
  assert.match(html, /<h1>Trace turn_html_1<\/h1>/);
  assert.match(html, /<dd>\$0\.0150<\/dd>/, 'cost adds up across requests');
  assert.match(html, /<dd>150 in · 50 out<\/dd>/);
  assert.match(html, /<dd>1 min 5 s<\/dd>/);
  // Timeline: each event, with arguments and results.
  assert.match(html, /Tool call: bash/);
  assert.match(html, /&quot;command&quot;: &quot;npm test&quot;/, 'tool arguments are pretty-printed');
  assert.match(html, /1 failing/);
  // Commands: what ran and how it exited.
  assert.match(html, /<code>npm test<\/code><div class="muted">Run the test suite<\/div>/);
  assert.match(html, /<span class="badge bad">1<\/span>/, 'a non-zero exit code stands out');
  assert.match(html, /<code>curl https:\/\/example\.com<\/code>/, 'falls back to the proposed command without argv');
  assert.match(html, /<span class="badge good">0<\/span>/);
  // Files changed, with line counts, and files too big to diff.
  assert.match(html, /<code>src\/app\.js<\/code><\/td><td>modified<\/td><td><span class="add">\+4<\/span> <span class="del">−1<\/span>/);
  assert.match(html, /<td>added<\/td>/);
  assert.match(html, /Too big to diff: <code>dist\/bundle\.js<\/code>/);
  // Network destinations, sorted and de-duplicated.
  assert.match(html, /<li><code>example\.com:443<\/code><\/li><li><code>registry\.npmjs\.org:443<\/code><\/li>/);
  // Light and dark mode.
  assert.match(html, /<meta name="color-scheme" content="light dark">/);
  assert.match(html, /@media \(prefers-color-scheme:dark\)/);
});

test('an empty trace still renders, with friendly placeholders', () => {
  const html = formatTraceHtml({ id: 't_empty', startedAt: 'not a date' });
  assert.match(html, /\(no prompt recorded\)/);
  assert.match(html, /No events were recorded\./);
  assert.match(html, /No commands were recorded\./);
  assert.match(html, /No file changes were recorded\./);
  assert.match(html, /No network destinations were recorded\./);
  assert.match(html, /<dd>unknown<\/dd>/, 'missing cost reads as unknown, not $0');
  assert.deepEqual(externalLoads(html), []);
});

test('very long tool output is cut so the file stays small enough to attach', () => {
  const long = 'x'.repeat(50_000);
  const html = formatTraceHtml(sampleTrace({ events: [{ kind: 'test', title: 'Tool result: cat', status: 'completed', raw: JSON.stringify({ output: long }) }] }));
  assert.ok(!html.includes(long));
  assert.match(html, /Showing the first 20,000 of 50,000 characters\. The JSON export has the rest\./);
});

test('traceTotals keeps an unknown cost as null', () => {
  assert.equal(traceTotals({ requests: [{ cost: null, input_tokens: 1 }] }).cost, null);
  assert.equal(traceTotals({ requests: [] }).duration, 'unknown');
  assert.equal(traceTotals({ startedAt: '2026-12-03T10:00:00Z', endedAt: '2026-12-03T10:00:00.250Z' }).duration, '250 ms');
  assert.equal(traceTotals({ startedAt: '2026-12-03T10:00:00.000Z', endedAt: '2026-12-03T10:00:59.960Z' }).duration, '1 min 0 s');
  assert.equal(traceTotals({ startedAt: '2026-12-03T10:00:00.000Z', endedAt: '2026-12-03T10:01:59.700Z' }).duration, '2 min 0 s');
});

test('Markdown and HTML exports distinguish partial and missing usage metrics', () => {
  const trace = sampleTrace({ requests: [
    { cost: 0.1, input_tokens: 10, output_tokens: null },
    { cost: null, input_tokens: null, output_tokens: null },
  ] });
  const md = formatTraceMarkdown(trace), html = formatTraceHtml(trace);
  assert.match(md, /\$0\.1000 \(partial: 1\/2 requests\)/);
  assert.match(html, /\$0\.1000 \(partial: 1\/2 requests\)/);
  assert.match(md, /10 \(partial: 1\/2 requests\) input · unknown output/);
  assert.match(html, /10 \(partial: 1\/2 requests\) in · unknown out/);
  const complete = sampleTrace({ requests: [{ cost: 0, input_tokens: 0, output_tokens: 0 }] });
  assert.match(formatTraceMarkdown(complete), /\$0\.0000/);
  assert.doesNotMatch(formatTraceMarkdown(complete), /partial/);
  assert.match(formatTraceHtml(complete), /0 in · 0 out/);
});

test('raytrace export --format html writes a recorded trace from the evidence store', async () => {
  const writer = openEvidenceStore(dbFile);
  const at = Date.now();
  writer.recordExchange({
    event_type: 'model.exchange', span_id: 'ex_html_1', trace_id: 'ex_html_1', session_id: 'sess_html',
    session_started_at: new Date(at - 1000).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: new Date(at).toISOString(), completed_at: new Date(at + 300).toISOString(),
    metrics: { cost: 0.002, input_tokens: 12, output_tokens: 7 },
    request: { headers: {}, bytes: 10, sha256: 'req', payload: { model: 'claude-sonnet', input: [{ role: 'user', type: 'message', content: 'List files <now>' }] } },
    response: { status: 200, headers: {}, bytes: 10, sha256: 'res', payload: { output: [{ type: 'function_call', call_id: 'call_ls', name: 'bash', arguments: '{"command":"ls"}' }] } },
  });
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('ex_html_1').turn_id;
  writer.close();

  const outFile = join(tempDir, 'trace.html');
  const html = await exportCommand(turnId, { format: 'html', output: outFile });
  assert.equal(readFileSync(outFile, 'utf8'), html);
  if (process.platform !== 'win32') assert.equal(statSync(outFile).mode & 0o777, 0o600);
  assert.match(html, new RegExp(`<h1>Trace ${turnId}</h1>`));
  assert.match(html, /List files &lt;now&gt;/);
  assert.match(html, /claude-sonnet/);
  assert.deepEqual(externalLoads(html), []);

  // Formats are case-insensitive, like the other two.
  assert.match(await exportCommand(turnId, { format: 'HTML', output: join(tempDir, 'upper.html') }), /^<!DOCTYPE html>/);
  await assert.rejects(() => exportCommand(turnId, { format: 'pdf' }), /Expected 'markdown', 'json', 'html' or 'otlp'/);
});

test('readTraces lists each call\'s network destinations from host-observed facts', async () => {
  const store = openEvidenceStore(join(tempDir, 'network.db'));
  try {
    const at = Date.now();
    store.recordExchange({
      event_type: 'model.exchange', span_id: 'ex_net_1', trace_id: 'ex_net_1', session_id: 'sess_net',
      session_started_at: new Date(at - 1000).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
      timestamp: new Date(at).toISOString(), completed_at: new Date(at + 100).toISOString(), metrics: {},
      request: { headers: {}, bytes: 1, sha256: 'a', payload: { model: 'm', input: [{ role: 'user', type: 'message', content: 'fetch it' }] } },
      response: { status: 200, headers: {}, bytes: 1, sha256: 'b', payload: { output: [{ type: 'function_call', call_id: 'call_net', name: 'bash', arguments: '{"command":"curl https://example.com"}' }] } },
    });
    const withFacts = {
      ...store,
      activityFactsForCalls: async (ids) => new Map(ids.includes('call_net') ? [['call_net', [
        { kind: 'dns', subject: 'example.com' },
        { kind: 'network', subject: 'example.com:443' },
        { kind: 'network', subject: 'example.com:443' },
        { kind: 'file', subject: 'out.html' },
      ]]] : []),
    };
    const [trace] = await readTraces(withFacts, { includeHistory: true });
    const call = trace.callVerifications.find((c) => c.call_id === 'call_net');
    // A lookup is how an address got its name, not a destination: only the
    // connection it named is listed (and a `file` fact is not network at all).
    assert.deepEqual(call.network, ['example.com:443']);
    // A sandbox that recorded nothing: the list is empty, not invented.
    const [local] = await readTraces(store, { includeHistory: true });
    assert.deepEqual(local.callVerifications.find((c) => c.call_id === 'call_net').network, []);
  } finally {
    store.close();
  }
});

test('timeline steps without a status show no status badge', () => {
  // Real timeline events (proxy/trace-view.mjs event()) carry no status.
  const html = formatTraceHtml(sampleTrace({ events: [{ kind: 'model', title: 'Model answer', detail: 'Done', time: '2026-12-03T10:00:02.000Z', raw: '{}' }] }));
  const timeline = html.match(/<ol class="timeline">[\s\S]*?<\/ol>/)?.[0] ?? '';
  assert.ok(timeline.includes('<li>'), 'the sample trace has timeline steps');
  assert.doesNotMatch(timeline, /class="badge[^"]*">unknown</);
});

test('HTML export renders Anthropic tool_result content, Chat role:tool content, and provider call IDs', () => {
  const html = formatTraceHtml({
    id: 'trace-html-providers',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    events: [
      { kind: 'test', title: 'Tool call: Bash', raw: JSON.stringify({ type: 'tool_use', id: 'toolu_h1', name: 'Bash', input: { command: 'npm test' } }) },
      { kind: 'test', title: 'Tool result: Bash', raw: JSON.stringify({ type: 'tool_result', tool_use_id: 'toolu_h1', content: 'All 12 tests passed.' }) },
      { kind: 'read', title: 'Tool result: bash', raw: JSON.stringify({ role: 'tool', tool_call_id: 'call_h2', content: 'README text' }) },
    ],
  });
  assert.match(html, /Call ID <code>toolu_h1<\/code>/);
  assert.match(html, /Call ID <code>call_h2<\/code>/);
  assert.match(html, /All 12 tests passed\./);
  assert.match(html, /README text/);
});

test('HTML and Markdown exports omit Call ID badges on non-tool Reasoning phase and Model answer events', () => {
  const trace = {
    id: 'trace-non-tool-ids',
    provider: 'openai',
    model: 'gpt-5',
    events: [
      { kind: 'model', title: 'Reasoning phase', detail: 'thinking', raw: JSON.stringify({ id: 'rs_123', type: 'reasoning', summary: [] }) },
      { kind: 'test', title: 'Tool call: Bash', raw: JSON.stringify({ id: 'fc_123', call_id: 'call_bash_1', type: 'function_call', name: 'Bash', arguments: '{"command":"ls"}' }) },
      { kind: 'model', title: 'Model answer', detail: 'done', raw: JSON.stringify({ id: 'msg_123', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }) },
    ],
  };
  const html = formatTraceHtml(trace);
  const md = formatTraceMarkdown(trace);
  assert.match(html, /Call ID <code>call_bash_1<\/code>/);
  assert.doesNotMatch(html, /Call ID <code>rs_123<\/code>/);
  assert.doesNotMatch(html, /Call ID <code>msg_123<\/code>/);
  assert.match(md, /\*\*Call ID:\*\* `call_bash_1`/);
  assert.doesNotMatch(md, /\*\*Call ID:\*\* `rs_123`/);
  assert.doesNotMatch(md, /\*\*Call ID:\*\* `msg_123`/);
});

test('HTML preserves JSON text including exact IDs, repeated keys and whitespace', () => {
  const json = '{"id":9223372036854775807, "tag":"<first>","tag":"second"}';
  const html = formatTraceHtml(sampleTrace({
    promptRaw: json, answer: json,
    events: [{ kind: 'test', title: 'Tool result: bash', raw: JSON.stringify({ output: json }) }],
  }));
  assert.equal(html.split(escapeHtml(json)).length - 1, 3);
  assert.ok(!html.includes('9223372036854776000'));
});
