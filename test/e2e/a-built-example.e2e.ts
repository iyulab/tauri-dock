import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exe, runnable } from './support/session.ts';

/**
 * Without the built example every end-to-end test below is skipped, and a skipped run exits successfully: on Windows
 * that would read as "all passed" when nothing ran. So where the tests can run, a missing build is a failure.
 */
test('the example app is built, so the end-to-end tests actually run', { skip: process.platform !== 'win32' && 'the end-to-end tests drive WebView2 and run on Windows only' }, () => {
  assert.ok(runnable, `the example binary was not found at ${exe}: run \`node examples/basic/scripts/vendor.mjs\`, then \`cargo build\` in examples/basic/src-tauri (or set DOCK_EXAMPLE_EXE)`);
});
