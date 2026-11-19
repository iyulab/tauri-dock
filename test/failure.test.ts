import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeInvokeFailure, DockCommandError } from '../guest-js/command-error.ts';
import { joinShowingFailure, type PageTarget } from '../guest-js/failure.ts';
import type { Transport } from '../guest-js/host.ts';
import { MemoryBroker } from '../guest-js/testing.ts';
import { seed } from './support/workspaces.ts';

/** Just enough of a document to see what the library put in the page. */
class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attributes: Record<string, string> = {};
  textContent: string | null = null;
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  text(): string {
    return [this.textContent ?? '', ...this.children.map((c) => c.text())].join('\n');
  }
}

function fakePage(): { page: PageTarget; body: FakeNode } {
  const body = new FakeNode();
  const page = { createElement: () => new FakeNode(), body } as unknown as PageTarget;
  return { page, body };
}

const refusedByTauri = 'dock.hello not allowed. Permissions associated with this command: dock:allow-hello, dock:default';

/** The transport of a window whose capability does not grant the plugin's permissions. */
function refused(label = 'main'): Transport {
  const transport = new MemoryBroker().transport(label);
  return { ...transport, hello: () => Promise.reject(describeInvokeFailure(refusedByTauri, label)) };
}

test('a window that cannot join says why inside the page, and the join still fails with the original error', async () => {
  const { page, body } = fakePage();
  await assert.rejects(
    joinShowingFailure(() => refused('dock-2'), {}, page),
    (e: unknown) => e instanceof DockCommandError && e.code === 'not-allowed',
  );
  assert.equal(body.children.length, 1, 'one message');
  const [box] = body.children;
  assert.ok(box);
  assert.equal(box.attributes['role'], 'alert');
  const shown = box.text();
  assert.match(shown, /could not join/i);
  assert.match(shown, /"dock:default"/, 'the permission to add');
  assert.match(shown, /capabilities/, 'where to add it');
  assert.match(shown, /"dock-2"/, 'the window that was refused');
});

test('the failure is shown whatever it was: an error the transport threw before any command ran', async () => {
  const { page, body } = fakePage();
  await assert.rejects(
    joinShowingFailure(() => {
      throw new Error('window.__TAURI_INTERNALS__ is undefined');
    }, {}, page),
    /__TAURI_INTERNALS__/,
  );
  assert.match(body.children[0]?.text() ?? '', /__TAURI_INTERNALS__/);
});

test('something that is not an Error is shown as text', async () => {
  const { page, body } = fakePage();
  const transport: Transport = { ...new MemoryBroker().transport('main'), hello: () => Promise.reject('plain string') };
  await assert.rejects(joinShowingFailure(() => transport, {}, page));
  assert.match(body.children[0]?.text() ?? '', /plain string/);
});

test('an app that renders the failure itself turns the message off', async () => {
  const { page, body } = fakePage();
  await assert.rejects(joinShowingFailure(() => refused(), { showFailure: false }, page), DockCommandError);
  assert.equal(body.children.length, 0);
});

test('a join that works adds nothing to the page', async () => {
  const { page, body } = fakePage();
  const broker = new MemoryBroker();
  const host = await joinShowingFailure(() => broker.transport('main'), { root: 'main', initial: seed() }, page);
  assert.equal(host.primary, true);
  assert.equal(body.children.length, 0);
  host.close();
});

test('where there is no page (plain Node, a test) the join just fails', async () => {
  await assert.rejects(joinShowingFailure(() => refused(), {}, undefined), DockCommandError);
  const { page } = fakePage();
  const noBody = { ...page, body: null } as unknown as PageTarget;
  await assert.rejects(joinShowingFailure(() => refused(), {}, noBody), DockCommandError, 'a script that runs before <body> exists');
});
