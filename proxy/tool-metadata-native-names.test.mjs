import test from 'node:test';
import assert from 'node:assert/strict';
import { callCategory } from './call-category.mjs';
import { callKind, nativeFileOperation } from './tool-metadata.mjs';

test('unknown tools with Object member names remain commands', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(callKind(name), 'command', name);
    assert.equal(nativeFileOperation(name, { path: 'project.txt' }), null, name);
    assert.equal(callCategory(name, {}).category, 'unsure', name);
  }
  assert.equal(callKind('Read'), 'file');
  assert.equal(nativeFileOperation('Read', { file_path: 'project.txt' }).op, 'read');
  assert.equal(callKind('mcp__server__constructor'), 'agent');
});


test('Codex, Gemini, OpenHands, and Hermes native file and agent tools do not classify as commands', () => {
  for (const [name, expectedOp] of [
    ['read_file', 'read'],
    ['view_file', 'read'],
    ['write_file', 'wrote'],
    ['create_file', 'wrote'],
    ['edit_file', 'wrote'],
    ['replace', 'wrote'],
    ['str_replace_editor', 'wrote'],
    ['list_dir', 'listed'],
    ['list_directory', 'listed'],
    ['search_file_content', 'listed'],
    ['grep_search', 'listed'],
  ]) {
    assert.equal(callKind(name), 'file', name);
    assert.equal(nativeFileOperation(name, { file_path: 'src/app.js', query: 'needle' })?.op, expectedOp, name);
  }
  for (const agentTool of ['web_extract', 'delegate_task', 'todo', 'clarify', 'SlashCommand']) {
    assert.equal(callKind(agentTool), 'agent', agentTool);
  }
});

test('editor tools classify command: "view" as read and edit commands as wrote', () => {
  for (const tool of ['str_replace_editor', 'str_replace_based_edit_tool', 'text_editor']) {
    assert.equal(callKind(tool), 'file', tool);
    assert.equal(nativeFileOperation(tool, { command: 'view', path: 'src/app.js' })?.op, 'read', `${tool} view`);
    assert.equal(nativeFileOperation(tool, { command: 'str_replace', path: 'src/app.js' })?.op, 'wrote', `${tool} str_replace`);
    assert.equal(nativeFileOperation(tool, { command: 'create', path: 'src/new.js' })?.op, 'wrote', `${tool} create`);
  }
});
