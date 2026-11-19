import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Applied, Fingerprint } from '../guest-js/index.ts';
import { findDivergence, joinDock } from '../guest-js/index.ts';
import { MemoryBroker } from '../guest-js/testing.ts';
import { build, seed, state, tick } from './support/workspaces.ts';

/** What an application does in its own tests: windows joined through the in-memory broker, no display, no runtime. */

test('the example in the documentation works: two windows share one workspace through the broker', async () => {
  const broker = new MemoryBroker();
  const main = await joinDock(broker.transport('main'), { root: 'main', initial: seed(), reopenWindows: false });
  broker.roots.set('dock-1', 'r2');
  const second = await joinDock(broker.transport('dock-1'));
  assert.equal((await main.submit({ type: 'activate', panel: 'x' })).ok, true);
  await tick();
  assert.equal(state(main), state(second));
  main.close();
  second.close();
});

test('onApplied sees every operation in the global order, whoever submitted it, with what the model made of it', async () => {
  const log: string[] = [];
  const broker = new MemoryBroker();
  const record = (label: string) => (a: Applied, outcome: { ok: boolean }) => log.push(`${label} #${a.seq} ${a.origin}:${a.op.type} ${outcome.ok ? 'ok' : 'refused'}`);
  const main = await joinDock(broker.transport('main'), { root: 'main', initial: seed(), reopenWindows: false, onApplied: record('main') });
  broker.roots.set('dock-1', 'r2');
  const second = await joinDock(broker.transport('dock-1'), { onApplied: record('dock-1') });
  await main.submit({ type: 'activate', panel: 'x' });
  await second.submit({ type: 'activate', panel: 'nope' });
  await tick();
  assert.deepEqual(log, [
    'main #1 main:activate ok',
    'dock-1 #1 main:activate ok',
    'main #2 dock-1:activate refused',
    'dock-1 #2 dock-1:activate refused',
  ]);
  main.close();
  second.close();
});

test('a callback that throws is reported and does not stop the operation', async () => {
  const errors: unknown[] = [];
  const broker = new MemoryBroker();
  const main = await joinDock(broker.transport('main'), {
    root: 'main',
    initial: seed(),
    reopenWindows: false,
    onError: (e) => errors.push(e),
    onApplied: () => {
      throw new Error('log failed');
    },
  });
  assert.equal((await main.submit({ type: 'activate', panel: 'x' })).ok, true);
  assert.deepEqual(errors.map((e) => (e as Error).message), ['log failed']);
  main.close();
});

test('windows at the same seq have the same fingerprint, and a difference at the same seq is named', async () => {
  const broker = new MemoryBroker();
  const main = await joinDock(broker.transport('main'), { root: 'main', initial: seed(), reopenWindows: false });
  broker.roots.set('dock-1', 'r2');
  const second = await joinDock(broker.transport('dock-1'));
  await main.submit({ type: 'activate', panel: 'x' });
  await tick();
  const a = { label: 'main', ...main.fingerprint() };
  const b = { label: 'dock-1', ...second.fingerprint() };
  assert.equal(a.seq, b.seq);
  assert.equal(a.hash, b.hash);
  assert.match(a.hash, /^[0-9a-f]{14}$/);
  assert.equal(findDivergence([a, b]), null);

  // what a window that forked looks like: same number, different state (the failure `store.replace` used to cause)
  const forked: Fingerprint & { label: string } = { label: 'dock-1', seq: a.seq, hash: '00000000000000' };
  assert.match(findDivergence([a, forked]) ?? '', /"main" and "dock-1" are both at seq 1 but hold different workspaces/);
  // a window that is behind is not a divergence
  assert.equal(findDivergence([a, { label: 'dock-1', seq: a.seq - 1, hash: '00000000000000' }]), null);
  main.close();
  second.close();
});

test('the fingerprint tells different workspaces apart', async () => {
  const broker = new MemoryBroker();
  const one = await joinDock(broker.transport('main'), { root: 'main', initial: seed(), reopenWindows: false });
  const other = new MemoryBroker();
  const two = await joinDock(other.transport('main'), { root: 'main', initial: build([{ type: 'add-root', root: 'main' }]), reopenWindows: false });
  assert.equal(one.fingerprint().seq, two.fingerprint().seq);
  assert.notEqual(one.fingerprint().hash, two.fingerprint().hash);
  one.close();
  two.close();
});

test('a host that was never closed does not keep the process alive, whatever its timers wait for', () => {
  // a root without a window arms the reconcile timer for a minute; a submit that is never answered arms the other one
  const script = `
    import { joinDock } from ${JSON.stringify(new URL('../guest-js/index.ts', import.meta.url).href)};
    import { MemoryBroker } from ${JSON.stringify(new URL('../guest-js/testing.ts', import.meta.url).href)};
    import { createWorkspace, tryApply } from '@iyulab/dock-core';
    let w = createWorkspace();
    for (const op of [{ type: 'add-root', root: 'main' }, { type: 'add-root', root: 'r2' }]) w = tryApply(w, op).workspace;
    const broker = new MemoryBroker();
    broker.hangNextSubmit = false;
    const host = await joinDock(broker.transport('main'), { root: 'main', initial: w, reopenWindows: false, reconcileGraceMs: 60000, submitTimeoutMs: 60000 });
    broker.hangNextSubmit = true;
    void host.submit({ type: 'add-root', root: 'r3' });
    console.log('joined; not closing');
  `;
  const started = Date.now();
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, `the process ended on its own (${run.stderr})`);
  assert.match(run.stdout, /joined; not closing/);
  assert.ok(Date.now() - started < 15000, 'and did not wait for a timer');
});
