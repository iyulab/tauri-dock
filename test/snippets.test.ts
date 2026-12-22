import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The README is code a reader copies. Its snippets live as files in `docs/snippets`, the README must show each of them
 * exactly, and they are checked as a consumer would meet them: the TypeScript under `strict` against the built package,
 * the capability as the JSON Tauri reads (and consistent with the example app that ships it), the Rust by compiling it
 * (`cargo test`, tests/readme.rs).
 */
const repo = fileURLToPath(new URL('..', import.meta.url));
const text = (...parts: string[]): string => readFileSync(join(repo, ...parts), 'utf8').replace(/\r\n/g, '\n');
const SNIPPETS = ['builder.rs', 'capability.json', 'drop-unknown-panels.ts', 'page.ts', 'open-in-new-window.ts', 'reset-layout.ts', 'show-workspace-of.ts'];

test('every file in docs/snippets appears in the README exactly as it is checked', () => {
  const readme = text('README.md');
  const files = readdirSync(join(repo, 'docs', 'snippets')).filter((f) => f !== 'README.md').sort();
  assert.deepEqual(files, [...SNIPPETS].sort(), 'a snippet file was added or removed: update this list and the README');
  for (const file of files) assert.ok(readme.includes(text('docs', 'snippets', file)), `${file} differs from its copy in README.md`);
});

test('the capability in the README is valid JSON and grants what the example app grants for the plugin', () => {
  const shown = JSON.parse(text('docs', 'snippets', 'capability.json')) as { windows: string[]; permissions: string[] };
  const shipped = JSON.parse(text('examples', 'basic', 'src-tauri', 'capabilities', 'default.json')) as { windows: string[]; permissions: string[] };
  assert.deepEqual(shown.windows, shipped.windows, 'the windows the example grants (the primary and every plugin window)');
  for (const permission of shown.permissions) assert.ok(shipped.permissions.includes(permission), `${permission} is shown in the README but not granted by the example`);
  assert.ok(shown.permissions.includes('dock:default'));
  assert.match(text('permissions', 'default.toml'), /\[default\]/, 'the permission set the README names exists');
});

test('the TypeScript snippets type-check strictly against the built package', { timeout: 300000 }, () => {
  // the build is part of the test: a stale dist-js would hide a changed export
  execSync('npm run build', { cwd: repo, stdio: 'pipe' });
  const tsc = join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.snippets.json'], { cwd: repo, stdio: 'pipe' });
});
