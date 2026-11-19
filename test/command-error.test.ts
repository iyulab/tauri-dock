import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeInvokeFailure, DockCommandError } from '../guest-js/command-error.ts';

test('a failure the plugin reports keeps its stable code', () => {
  const e = describeInvokeFailure({ code: 'bad-snapshot', message: 'snapshot at seq 1 is behind the stored one at seq 2' }, 'main');
  assert.ok(e instanceof DockCommandError);
  assert.equal((e as DockCommandError).code, 'bad-snapshot');
});

test('a missing permission says what to add and where, instead of a bare string', () => {
  const raw = 'dock.hello not allowed. Permissions associated with this command: dock:allow-hello, dock:default';
  const e = describeInvokeFailure(raw, 'dock-3');
  assert.ok(e instanceof DockCommandError);
  const { code, message } = e as DockCommandError;
  assert.equal(code, 'not-allowed');
  assert.ok(message.includes(raw), 'Tauri\'s own text is kept');
  assert.match(message, /"dock:default"/);
  assert.match(message, /"dock-3"/, 'names the window that was refused');
  assert.match(message, /capabilities/);
});

test('anything else passes through unchanged', () => {
  const plain = new Error('boom');
  assert.equal(describeInvokeFailure(plain, 'main'), plain);
  assert.equal(describeInvokeFailure('some other string', 'main'), 'some other string');
  assert.equal(describeInvokeFailure(undefined, 'main'), undefined);
});
