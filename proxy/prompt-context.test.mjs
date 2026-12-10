import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contextItemText,
  contextSummaryRequest,
  fileOperations,
  outputBody,
  parseContextSummary,
  promptContext,
} from './prompt-context.mjs';

test('outputBody strips Codex header and trims only trailing whitespace', () => {
  assert.equal(
    outputBody('Chunk ID: abc\nWall time: 0.12s\nOutput:\n  line 1\nline 2  \n\n'),
    '  line 1\nline 2',
  );
  assert.equal(outputBody('  plain output  \n\t '), '  plain output');
  assert.equal(outputBody('Wall time: 0s\nOutput:\n   \n'), '');
  assert.equal(outputBody(''), '');
});

test('fileOperations handles patch headers, redirects, quoted strings, readers, searches, listings, and empty inputs', () => {
  assert.deepEqual(fileOperations(''), []);
  assert.deepEqual(fileOperations(null), []);
  assert.deepEqual(fileOperations(undefined), []);

  // Patch headers return early and ignore trailing shell text.
  assert.deepEqual(
    fileOperations('*** Add File: src/new.mjs\n+code\n*** Update File: src/old.mjs\necho x > ignored.txt'),
    [
      { path: 'src/new.mjs', op: 'wrote' },
      { path: 'src/old.mjs', op: 'wrote' },
    ],
  );

  // Quoted strings with spaces/punctuation are masked; plain quoted paths stay intact.
  assert.deepEqual(
    fileOperations(`echo '{"pretest": "a > b; c | d"}' && cat "src/app.mjs"`),
    [{ path: 'src/app.mjs', op: 'read' }],
  );

  // Redirects write files, skip /dev/null, and do not confuse stderr 2> redirects.
  assert.deepEqual(
    fileOperations('echo hi > out.txt && echo more >> log.txt && echo drop > /dev/null && cmd 2> err.log'),
    [
      { path: 'out.txt', op: 'wrote' },
      { path: 'log.txt', op: 'wrote' },
    ],
  );

  // Readers with full paths and numeric flag arguments.
  assert.deepEqual(
    fileOperations('/usr/bin/head -n 20 src/a.mjs src/b.mjs'),
    [
      { path: 'src/a.mjs', op: 'read' },
      { path: 'src/b.mjs', op: 'read' },
    ],
  );

  // sed -n reads files after its pattern; sed without -n produces no read op.
  assert.deepEqual(
    fileOperations("sed -n '/target/p' src/a.mjs"),
    [{ path: 'src/a.mjs', op: 'read' }],
  );
  assert.deepEqual(
    fileOperations("sed -n '1,50p' src/app.ts"),
    [{ path: 'src/app.ts', op: 'read' }],
  );
  assert.deepEqual(
    fileOperations("sed -n -e '1,50p' -e 's/a/b/' src/app.ts src/other.ts"),
    [{ path: 'src/app.ts', op: 'read' }, { path: 'src/other.ts', op: 'read' }],
  );
  assert.deepEqual(fileOperations("sed -n '1,50p'"), []);
  assert.deepEqual(fileOperations("sed 's/foo/bar/' src/a.mjs"), []);

  // grep/rg read vs listing flags.
  assert.deepEqual(fileOperations('rg needle src/a.mjs src/b.mjs'), [
    { path: 'src/a.mjs', op: 'read' },
    { path: 'src/b.mjs', op: 'read' },
  ]);
  assert.deepEqual(fileOperations('grep -l needle src/a.mjs'), [
    { path: 'src/a.mjs', op: 'listed' },
  ]);
  assert.deepEqual(fileOperations('rg --files src'), [
    { path: 'src', op: 'listed' },
  ]);

  // ls/find/tree default to '.' when no path is given, and tee records writes.
  assert.deepEqual(fileOperations('ls -la'), [{ path: '.', op: 'listed' }]);
  assert.deepEqual(fileOperations("find src -name '*.mjs'"), [{ path: 'src', op: 'listed' }]);
  assert.deepEqual(fileOperations('echo ok | tee a.log b.log'), [
    { path: 'a.log', op: 'wrote' },
    { path: 'b.log', op: 'wrote' },
  ]);
});

test('promptContext handles empty, null, and malformed entries safely', () => {
  const empty = promptContext(null, '');
  assert.equal(empty.prompt_index, -1);
  assert.deepEqual(empty.earlierPrompts, []);
  assert.deepEqual(empty.answers, []);
  assert.deepEqual(empty.files, []);
  assert.deepEqual(empty.internals, []);
  assert.deepEqual(empty.totals, { items: 0, chars: 2 });

  const malformed = promptContext({
    payload: { instructions: 42, tools: 'not-an-array', input: 'not-an-array' },
  }, 'hello');
  assert.equal(malformed.prompt_index, -1);
  assert.deepEqual(malformed.internals, []);
  assert.deepEqual(malformed.totals, { items: 0, chars: 2 });
});

test('promptContext classifies internals, prompts, answers, native/shell files, shared output, repeats, and used_later', () => {
  const entry = {
    payload: {
      instructions: 'Top-level system instructions.',
      tools: [
        { name: 'Read' },
        { type: 'namespace', tools: [{ name: 'fs_list' }, { name: 'fs_stat' }] },
      ],
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: '<claude-code:file>attached</claude-code:file>' }] },
        { role: 'developer', content: [{ type: 'input_text', text: '<claude-code:custom_note>note</claude-code:custom_note>' }] },
        { role: 'system', content: [{ type: 'input_text', text: '<skills_instructions>use skills</skills_instructions>' }] },
        { role: 'developer', content: [{ type: 'input_text', text: '<permissions mode="strict" />' }] },
        { role: 'developer', content: [{ type: 'input_text', text: 'General developer note.' }] },
        {
          role: 'user',
          content: [{
            type: 'input_text',
            text: '<environment_context><cwd>/workspace</cwd><shell>bash</shell><sandbox_mode>local</sandbox_mode></environment_context>',
          }],
        },
        { role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\nKeep changes small.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Earlier user question.' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Earlier assistant answer.' }] },
        {
          type: 'function_call',
          call_id: 'call-repeat-1',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'cd /workspace && cat src/alpha.mjs' }),
        },
        {
          type: 'function_call_output',
          call_id: 'call-repeat-1',
          output: 'Wall time: 0.1s\nOutput:\nconst initialHelper = 1;',
        },
        { role: 'user', content: [{ type: 'input_text', text: 'Fix billing calculation now.' }] },
        {
          type: 'function_call',
          call_id: 'call-repeat-2',
          name: 'Bash',
          arguments: JSON.stringify({ command: ['/bin/bash', '-lc', 'cat src/alpha.mjs'] }),
        },
        {
          type: 'function_call_output',
          call_id: 'call-repeat-2',
          output: 'Wall time: 0.1s\nOutput:\nexport function calculateInvoiceTotal() {\n  const ledgerBalance = 42;\n  const billingCycle = "monthly";\n  const fourthExtraWord = 9;\n}',
        },
        {
          type: 'function_call',
          call_id: 'call-shared',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'cat src/one.mjs; cat src/two.mjs' }),
        },
        {
          type: 'function_call_output',
          call_id: 'call-shared',
          output: 'shared content',
        },
        {
          type: 'function_call',
          call_id: 'call-native-read',
          name: 'Read',
          arguments: JSON.stringify({ file_path: 'src/native.mjs' }),
        },
        {
          type: 'function_call_output',
          call_id: 'call-native-read',
          output: 'export const nativeSentinel = true;',
        },
        {
          type: 'function_call',
          call_id: 'call-write',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'echo done > dist/out.txt' }),
        },
        {
          type: 'function_call_output',
          call_id: 'call-write',
          output: 'wrote ok',
        },
        {
          type: 'function_call_output',
          call_id: 'call-orphan',
          output: 'ignored because no matching call',
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Checked initialHelper and nativeSentinel.' }],
        },
      ],
    },
  };

  const ctx = promptContext(
    entry,
    'Fix billing calculation now.',
    'Updated calculateInvoiceTotal, ledgerBalance, billingCycle, and fourthExtraWord.',
  );

  // Prompt index and earlier/current splitting.
  assert.equal(ctx.prompt_index, 11);
  assert.equal(ctx.earlierPrompts.length, 1);
  assert.equal(ctx.earlierPrompts[0].text, 'Earlier user question.');
  assert.deepEqual(
    ctx.answers.map((a) => ({ text: a.text, when: a.when })),
    [
      { text: 'Earlier assistant answer.', when: 'before' },
      { text: 'Checked initialHelper and nativeSentinel.', when: 'this prompt' },
    ],
  );

  // Internals classification and environment field extraction.
  const internalKinds = ctx.internals.map((i) => i.kind);
  assert.deepEqual(internalKinds, [
    'System prompt',
    'File',
    'Claude Code reminder',
    'Skills',
    'Permissions',
    'Developer instructions',
    'Environment',
    'AGENTS.md',
    'Tools',
  ]);
  const envInternal = ctx.internals.find((i) => i.kind === 'Environment');
  assert.deepEqual(envInternal?.fields, { cwd: '/workspace', shell: 'bash', sandbox_mode: 'local' });
  const toolsInternal = ctx.internals.find((i) => i.kind === 'Tools');
  assert.deepEqual(toolsInternal?.names, ['Read', 'fs_list', 'fs_stat']);

  // Repeated read merges counts/chars, keeps longest excerpt, keeps 'before', caps used_later at 3, and cd does not trigger shared_output.
  const alpha = ctx.files.find((f) => f.path === 'src/alpha.mjs');
  assert.ok(alpha);
  assert.equal(alpha.reads, 2);
  assert.equal(alpha.when, 'before');
  assert.equal(alpha.lines, 5);
  assert.equal(alpha.call_id, 'call-repeat-2');
  assert.equal(alpha.shared_output, false);
  assert.equal(alpha.used_later.length, 3);
  assert.ok(alpha.used_later.includes('initialHelper'));

  // Multi-segment shell read marks shared_output = true.
  const one = ctx.files.find((f) => f.path === 'src/one.mjs');
  const two = ctx.files.find((f) => f.path === 'src/two.mjs');
  assert.equal(one?.shared_output, true);
  assert.equal(two?.shared_output, true);

  // Native file tool is tracked via 'tool'.
  const nativeFile = ctx.files.find((f) => f.path === 'src/native.mjs');
  assert.equal(nativeFile?.via, 'tool');
  assert.equal(nativeFile?.op, 'read');
  assert.deepEqual(nativeFile?.used_later, ['nativeSentinel']);

  // Written file has 0 chars, 0 lines, and shared_output = false.
  const written = ctx.files.find((f) => f.path === 'dist/out.txt');
  assert.equal(written?.op, 'wrote');
  assert.equal(written?.chars, 0);
  assert.equal(written?.lines, 0);
  assert.equal(written?.shared_output, false);

  // Files are sorted by chars descending, then path ascending.
  for (let i = 1; i < ctx.files.length; i += 1) {
    const prev = ctx.files[i - 1];
    const curr = ctx.files[i];
    assert.ok(prev.chars > curr.chars || (prev.chars === curr.chars && prev.path.localeCompare(curr.path) <= 0));
  }
});

test('promptContext falls back to prefix match and then last real user message for prompt_index', () => {
  const entry = {
    payload: {
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'First prompt with extra details here' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Second prompt full text' }] },
        { role: 'user', content: [{ type: 'input_text', text: '<user_instructions>harness</user_instructions>' }] },
      ],
    },
  };

  const prefixMatch = promptContext(entry, 'First prompt');
  assert.equal(prefixMatch.prompt_index, 0);

  const fallbackMatch = promptContext(entry, 'Unmatched prompt text');
  assert.equal(fallbackMatch.prompt_index, 1);
  assert.equal(fallbackMatch.earlierPrompts.length, 1);
});

test('contextSummaryRequest returns null when nothing to summarize and builds deterministic clipped payloads otherwise', () => {
  assert.equal(
    contextSummaryRequest({ earlierPrompts: [], answers: [{ when: 'this prompt', text: 'Now' }] }, 'gpt-4.1-mini'),
    null,
  );

  const longPrompt = 'p'.repeat(800);
  const longAnswer = 'a'.repeat(800);
  const context = {
    earlierPrompts: [{ text: longPrompt }],
    answers: [
      { when: 'before', text: longAnswer },
      { when: 'this prompt', text: 'Should be excluded' },
    ],
  };

  const req1 = contextSummaryRequest(context, 'gpt-4.1-mini');
  const req2 = contextSummaryRequest(context, 'gpt-4.1-mini');
  const reqDiffModel = contextSummaryRequest(context, 'gpt-5-mini');

  assert.ok(req1);
  assert.equal(req1.key, req2.key);
  assert.notEqual(req1.key, reqDiffModel.key);
  assert.equal(req1.payload.model, 'gpt-4.1-mini');
  assert.equal(req1.payload.store, false);
  assert.equal(req1.payload.stream, false);
  assert.equal(req1.payload.max_output_tokens, 500);
  assert.deepEqual(req1.payload.reasoning, { effort: 'low' });

  const parsedInput = JSON.parse(req1.payload.input);
  assert.equal(parsedInput.earlier_prompts.length, 1);
  assert.equal(parsedInput.earlier_prompts[0].length, 600);
  assert.equal(parsedInput.earlier_answers.length, 1);
  assert.equal(parsedInput.earlier_answers[0].length, 600);
});

test('parseContextSummary parses fenced JSON, enforces type/length bounds, and throws on invalid JSON', () => {
  const valid = parseContextSummary({
    output: [{
      type: 'message',
      content: [{
        type: 'output_text',
        text: `\`\`\`json\n${JSON.stringify({
          prompts: ['First prompt', 123, null, 'x'.repeat(250)],
          answers: 'y'.repeat(450),
        })}\n\`\`\``,
      }],
    }],
  });
  assert.equal(valid.prompts.length, 2);
  assert.equal(valid.prompts[0], 'First prompt');
  assert.equal(valid.prompts[1].length, 200);
  assert.equal(valid.answers.length, 400);

  const nonMatchingTypes = parseContextSummary({
    output: [{
      type: 'message',
      content: [{ type: 'output_text', text: '{"prompts":"not-array","answers":99}' }],
    }],
  });
  assert.deepEqual(nonMatchingTypes, { prompts: [], answers: '' });

  assert.throws(
    () => parseContextSummary({ output: [{ type: 'message', content: [{ type: 'output_text', text: '{bad' }] }] }),
    /invalid JSON/i,
  );
  assert.throws(() => parseContextSummary(null), /invalid JSON/i);
});

test('contextItemText returns instructions, tools JSON, stripped tool outputs, message text, and null for invalid indexes', () => {
  const entry = {
    payload: {
      instructions: 'System prompt text',
      tools: [{ name: 'Read' }],
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Hello agent' }] },
        { type: 'function_call_output', call_id: 'c1', output: 'Wall time: 0.1s\nOutput:\nclean body\n  ' },
        { type: 'function_call', call_id: 'c2', name: 'Read', arguments: '{"file_path":"a.js"}' },
      ],
    },
  };

  assert.equal(contextItemText(entry, 'instructions'), 'System prompt text');
  assert.equal(contextItemText(entry, 'tools'), JSON.stringify([{ name: 'Read' }], null, 2));
  assert.equal(contextItemText(entry, 0), 'Hello agent');
  assert.equal(contextItemText(entry, '1'), 'clean body');
  assert.equal(contextItemText(entry, 2), '{"file_path":"a.js"}');
  assert.equal(contextItemText(entry, 99), null);
  assert.equal(contextItemText(null, 'instructions'), null);
  assert.equal(contextItemText({ payload: { instructions: 123, tools: 'bad' } }, 'instructions'), null);
  assert.equal(contextItemText({ payload: { instructions: 123, tools: 'bad' } }, 'tools'), null);
});

test('promptContext and contextItemText extract Chat Completions messages, assistant.tool_calls, and role:tool file reads', () => {
  const entry = {
    payload: {
      model: 'openai/gpt-4o-mini',
      tools: [{ type: 'function', function: { name: 'bash' } }],
      messages: [
        { role: 'user', content: 'Inspect README and summarize' },
        { role: 'assistant', content: 'Reading file.', tool_calls: [{ id: 'call_chat_1', type: 'function', function: { name: 'bash', arguments: '{"command":"cat README.md"}' } }] },
        { role: 'tool', tool_call_id: 'call_chat_1', content: 'Architecture overview for RayTrace proxy' },
      ],
    },
  };
  const ctx = promptContext(entry, 'Inspect README and summarize', 'The Architecture overview explains RayTrace.');
  assert.equal(ctx.totals.items, 3);
  assert.equal(ctx.files.length, 1);
  assert.equal(ctx.files[0].path, 'README.md');
  assert.equal(ctx.files[0].op, 'read');
  assert.equal(ctx.files[0].call_id, 'call_chat_1');
  assert.ok(ctx.files[0].used_later.includes('Architecture'));
  assert.equal(contextItemText(entry, 2), 'Architecture overview for RayTrace proxy');
});

test('promptContext and contextItemText extract Anthropic /v1/messages system blocks, assistant tool_use, and user tool_result', () => {
  const entry = {
    payload: {
      model: 'claude-sonnet-4-5',
      system: [{ type: 'text', text: 'Follow repo style guide.' }],
      tools: [{ name: 'Read' }],
      messages: [
        { role: 'user', content: 'Check config.json and answer' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'config.json' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"timeout":5000}' }] },
      ],
    },
  };
  const ctx = promptContext(entry, 'Check config.json and answer', 'The timeout setting is 5000.');
  assert.equal(ctx.prompt_index, 0);
  assert.equal(ctx.internals[0].kind, 'System prompt');
  assert.equal(ctx.internals[0].excerpt, 'Follow repo style guide.');
  assert.equal(ctx.files.length, 1);
  assert.equal(ctx.files[0].path, 'config.json');
  assert.equal(ctx.files[0].call_id, 'toolu_1');
  assert.ok(ctx.files[0].used_later.includes('timeout'));
  assert.equal(contextItemText(entry, 'instructions'), 'Follow repo style guide.');
  assert.equal(contextItemText(entry, 2), '{"timeout":5000}');
});

test('promptContext keeps Anthropic turn-1 tool_result out of earlierPrompts on turn 2 and marks its file before', () => {
  const entry = {
    payload: {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'user', content: 'Inspect config.json first' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_t1', name: 'Read', input: { file_path: 'config.json' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_t1', content: '{"timeout":5000}' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Timeout is 5000ms.' }] },
        { role: 'user', content: 'Now explain why' },
      ],
    },
  };
  const ctx = promptContext(entry, 'Now explain why', 'The timeout prevents stalled requests.');
  assert.equal(ctx.prompt_index, 4);
  assert.equal(ctx.earlierPrompts.length, 1);
  assert.equal(ctx.earlierPrompts[0].text, 'Inspect config.json first');
  assert.equal(ctx.files.length, 1);
  assert.equal(ctx.files[0].path, 'config.json');
  assert.equal(ctx.files[0].when, 'before');
});

test('contextItemText formats top-level tool_use object input as JSON rather than [object Object]', () => {
  const entry = {
    payload: {
      input: [
        { role: 'user', type: 'message', content: 'Run check' },
        { type: 'tool_use', call_id: 'tu_obj', name: 'Bash', input: { command: 'npm test' } },
        { type: 'function_call_output', call_id: 'tu_obj', output: 'ok' },
      ],
    },
  };
  assert.equal(contextItemText(entry, 1), '{"command":"npm test"}');
});

test('fileOperations ignores grep and rg value flags and handles -e/--regexp/--files globs', () => {
  assert.deepEqual(fileOperations("rg -g '*.ts' handleError src/"), [
    { path: 'src/', op: 'read' },
  ]);
  assert.deepEqual(fileOperations('rg -t ts handleError src/'), [
    { path: 'src/', op: 'read' },
  ]);
  assert.deepEqual(fileOperations('grep -e foo -e bar src/a.ts'), [
    { path: 'src/a.ts', op: 'read' },
  ]);
  assert.deepEqual(fileOperations("rg --regexp=foo --glob='*.mjs' src/a.mjs src/b.mjs"), [
    { path: 'src/a.mjs', op: 'read' },
    { path: 'src/b.mjs', op: 'read' },
  ]);
  assert.deepEqual(fileOperations("rg --files -g '*.ts' src"), [
    { path: 'src', op: 'listed' },
  ]);
  assert.deepEqual(fileOperations('grep -rl needle src/'), [
    { path: 'src/', op: 'listed' },
  ]);
});

test('promptContext keeps tool_use/tool_calls JSON out of answers and deduplicates shared output in file_chars', () => {
  const big = 'const x = 1;\n'.repeat(20);
  const entry = {
    payload: {
      model: 'claude-haiku-3-5',
      messages: [
        { role: 'user', content: 'First prompt' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'cat a.ts && cat b.ts' } }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: big }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checked both files.' },
            { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'cat c.ts' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'c' }] },
        { role: 'user', content: 'Second prompt' },
      ],
    },
  };
  const ctx = promptContext(entry, 'Second prompt', '');
  assert.deepEqual(
    ctx.answers.map((a) => ({ index: a.index, when: a.when, text: a.text })),
    [{ index: 3, when: 'before', text: 'Checked both files.' }],
  );
  assert.equal(contextSummaryRequest(ctx, 'gpt-4.1-mini').payload.input.includes('cat a.ts'), false);
  const expectedShared = big.trimEnd().length;
  assert.equal(ctx.files.find((f) => f.path === 'a.ts').chars, expectedShared);
  assert.equal(ctx.files.find((f) => f.path === 'b.ts').chars, expectedShared);
  assert.equal(ctx.file_chars, expectedShared + 1);

  const chatEntry = {
    payload: {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'user', content: 'Run tool' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'bash', arguments: '{"command":"cat README.md"}' } }],
        },
        { role: 'tool', tool_call_id: 'tc_1', content: 'hello' },
        { role: 'user', content: 'Next' },
      ],
    },
  };
  assert.deepEqual(promptContext(chatEntry, 'Next', '').answers, []);
});

test('promptContext attributes Hermes native read_file/write_file/search_files tool calls to files', () => {
  const hermesEntry = {
    payload: {
      model: 'hermes-3',
      messages: [
        { role: 'user', content: 'Inspect src/app.ts' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'h1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/app.ts"}' } },
            { id: 'h2', type: 'function', function: { name: 'write_file', arguments: '{"path":"src/out.ts","content":"x"}' } },
            { id: 'h3', type: 'function', function: { name: 'search_files', arguments: '{"query":"TODO","path":"src"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'h1', content: 'const app = 1;' },
        { role: 'tool', tool_call_id: 'h2', content: 'ok' },
        { role: 'tool', tool_call_id: 'h3', content: 'src/app.ts:1' },
      ],
    },
  };
  const ctx = promptContext(hermesEntry);
  assert.deepEqual(
    ctx.files.map((f) => ({ op: f.op, path: f.path })),
    [
      { op: 'read', path: 'src/app.ts' },
      { op: 'listed', path: 'src' },
      { op: 'wrote', path: 'src/out.ts' },
    ],
  );
  assert.ok(ctx.file_chars > 0);
});
