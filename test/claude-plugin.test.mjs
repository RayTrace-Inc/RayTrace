import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));

const marketplace = readJson('.claude-plugin/marketplace.json');
const pluginDir = 'plugins/raytrace';
const manifest = readJson(`${pluginDir}/.claude-plugin/plugin.json`);
const mcpConfig = readJson(`${pluginDir}/.mcp.json`);
const server = readJson('server.json');

test('the marketplace lists the plugin at a directory that exists', () => {
  assert.equal(marketplace.name, 'raytrace');
  assert.equal(marketplace.plugins.length, 1);
  const [entry] = marketplace.plugins;
  assert.equal(entry.name, manifest.name);
  assert.equal(entry.source, `./${pluginDir}`);
  assert.equal(existsSync(join(root, pluginDir, '.claude-plugin', 'plugin.json')), true);
});

test('the plugin leaves version unset so it cannot drift from the npm release', () => {
  assert.equal('version' in manifest, false);
  assert.equal('version' in marketplace.plugins[0], false);
});

test('the plugin starts the same MCP server the registry publishes', () => {
  const npm = server.packages.find((entry) => entry.registryType === 'npm');
  const args = mcpConfig.mcpServers.raytrace.args;
  assert.equal(mcpConfig.mcpServers.raytrace.command, 'npx');
  assert.deepEqual(args, ['-y', `${npm.identifier}@latest`, ...npm.packageArguments.map((arg) => arg.value)]);
});

test('the plugin ships the repository skills through one symlink', () => {
  const link = join(root, pluginDir, 'skills');
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(realpathSync(link), realpathSync(join(root, 'skills')));
});

test('each skill folder name matches the name in its SKILL.md', () => {
  const folders = readdirSync(join(root, 'skills'), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  assert.deepEqual(folders.map((entry) => entry.name).sort(), ['audit-agent-trace', 'verify-agent-run']);
  for (const folder of folders) {
    const skill = readFileSync(join(root, 'skills', folder.name, 'SKILL.md'), 'utf8');
    assert.match(skill, new RegExp(`^---\\nname: ${folder.name}\\n`), folder.name);
  }
});
