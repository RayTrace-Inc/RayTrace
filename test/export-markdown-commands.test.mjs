import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceMarkdown } from '../src/export.mjs';

const observed = (verification) => formatTraceMarkdown({ id: 'trace-1', events: [], callVerifications: [verification] })
  .split('## Observed Execution\n\n')[1].split('\n')[0];

test('Markdown export shows commands with && and redirects as they were typed', () => {
  const line = observed({ name: 'Bash', call_id: 'call_1', status: 'completed', proposed: 'npm test 2>&1 && npm run build > build.log' });
  // Entities aren't decoded inside a code span, so escaping showed `&amp;&amp;` to the reader.
  assert.ok(line.includes('`npm test 2>&1 && npm run build > build.log`'), line);
  assert.doesNotMatch(line, /&amp;|&gt;|&lt;/);
});

test('a backtick inside a command or call id does not close the code span early', () => {
  const line = observed({ name: 'Bash', call_id: 'call_1', status: 'completed', proposed: 'tee `date`.log' });
  assert.ok(line.includes('proposed: ``tee `date`.log``'), line);

  const edge = observed({ name: 'Bash', call_id: 'call_`x`', status: 'completed', proposed: '`whoami`' });
  assert.ok(edge.includes('(`` call_`x` ``)'), edge);
  // Padded with a space so a leading or trailing backtick stays part of the text.
  assert.ok(edge.includes('proposed: `` `whoami` ``'), edge);
});

test('a multi-line command or error stays on its own list line', () => {
  const markdown = formatTraceMarkdown({ id: 'trace-1', events: [], callVerifications: [
    { name: 'Bash', call_id: 'call_1', status: 'failed', proposed: 'cat <<EOF > a.txt\nhello\nEOF', error: 'line one\nline two <stderr>' },
    { name: 'Read', call_id: 'call_2', status: 'completed', proposed: 'README.md' },
  ] });
  const section = markdown.split('## Observed Execution\n\n')[1].trim().split('\n');
  assert.equal(section.length, 2, section.join('\n'));
  assert.ok(section[0].includes('`cat <<EOF > a.txt hello EOF`'), section[0]);
  assert.ok(section[0].includes('error: `line one line two <stderr>`'), section[0]);
  assert.ok(section[1].startsWith('- **Read**'), section[1]);
});

test('the call id of a timeline event uses the same code span', () => {
  const markdown = formatTraceMarkdown({ id: 'trace-1', events: [
    { title: 'Tool call: Bash', kind: 'tool', raw: JSON.stringify({ call_id: 'toolu_`1`', arguments: '{}' }) },
  ] });
  assert.ok(markdown.includes('- **Call ID:** `` toolu_`1` ``'), markdown);
});
