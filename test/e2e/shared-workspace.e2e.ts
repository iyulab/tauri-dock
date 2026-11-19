import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { launch, type App, type Page } from './support/cdp.ts';

/**
 * The example app, started for real: two windows share one workspace through the plugin. Run with `npm run e2e`
 * after building the example (`examples/basic`). Skipped where the app is not built or the platform is not Windows.
 */

const exe = process.env['DOCK_EXAMPLE_EXE'] ?? join(process.env['CARGO_TARGET_DIR'] ?? 'target', 'debug', 'dock-basic-example.exe');
const shots = process.env['DOCK_E2E_SHOTS'];
const runnable = process.platform === 'win32' && existsSync(exe);

let started: App | undefined;
const running = (): App => {
  if (!started) throw new Error('the app is not running');
  return started;
};
const windows = new Map<string, Page>();
const seen = new Set<string>();

async function windowNamed(label: string, timeoutMs = 20000): Promise<Page> {
  const known = windows.get(label);
  if (known) return known;
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (const info of await running().pages()) {
      if (seen.has(info.id)) continue;
      const page = await running().page((p) => p.id === info.id, label);
      const name = await page.eval<string | null>('window.dock?.host?.label ?? null').catch(() => null);
      if (name === null) continue; // not ready yet: look again next round
      seen.add(info.id);
      windows.set(name, page);
      if (name === label) return page;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no window ${label}`);
}

const stateOf = (page: Page) => page.eval<string>('JSON.stringify(dock.host.store.getState())');
const seqOf = (page: Page) => page.eval<number>('dock.host.seq');
const tabs = (page: Page) =>
  page.eval<string[]>(`[...dock.element.shadowRoot.querySelectorAll('.tab .label')].map((n) => n.textContent)`);

async function converged(pages: Page[], seq: number): Promise<void> {
  for (const page of pages) await page.waitFor(`dock.host.seq === ${seq}`, `seq ${seq}`);
  const states = await Promise.all(pages.map(stateOf));
  for (const s of states) assert.equal(s, states[0], 'every window holds the same workspace');
}

after(() => {
  for (const page of windows.values()) page.close();
  started?.stop();
});

test('two windows share one workspace', { skip: !runnable && 'needs the built example on Windows', timeout: 120000 }, async () => {
  started = await launch(exe);
  const main = await windowNamed('main');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');
  assert.equal(await seqOf(main), 0);
  assert.deepEqual((await tabs(main)).sort(), ['Console', 'Editor', 'Files', 'Search']);
  if (shots) await main.screenshot(join(shots, '1-main.png'));

  // a window is opened by a real click, and joins with the workspace as it is
  const button = await main.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById('new-window').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await main.click(button.x, button.y);
  const second = await windowNamed('dock-1');
  await second.waitFor('dock.host.root', 'its root');
  const root = await second.eval<string>('dock.host.root');
  assert.notEqual(root, 'main');
  assert.equal(await second.eval('dock.host.primary'), false);
  await converged([main, second], 1);
  assert.deepEqual(await tabs(second), [], 'a new root is empty');
  if (shots) await second.screenshot(join(shots, '2-second-empty.png'));

  // an operation of one window changes both
  const moved = await main.eval<{ ok: boolean; seq: number }>(
    `dock.host.submit({ type: 'move-panel', panel: 'editor', to: { kind: 'root', root: ${JSON.stringify(root)}, ids: { group: 'g9' } } })`,
  );
  assert.deepEqual(moved, { ok: true, seq: 2 });
  await converged([main, second], 2);
  assert.deepEqual(await tabs(second), ['Editor']);
  assert.ok(!(await tabs(main)).includes('Editor'));
  if (shots) await second.screenshot(join(shots, '3-second-editor.png'));

  // a real click on a tab in one window is an intent that comes back in the order and shows in the other
  const files = await main.eval<{ x: number; y: number }>(
    `(() => { const t = [...dock.element.shadowRoot.querySelectorAll('.tab')].find((n) => n.textContent.includes('Files')); const r = t.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
  );
  await main.click(files.x, files.y);
  await converged([main, second], 3);
  assert.ok(JSON.parse(await stateOf(second)).roots.main.node.children.some((n: { kind: string; active?: string }) => n.kind === 'tabs' && n.active === 'files'), 'the other window saw the activation');

  // a refused operation is refused everywhere and costs one place in the order
  const refused = await second.eval<{ ok: boolean; error?: { code: string } }>(`dock.host.submit({ type: 'activate', panel: 'ghost' })`);
  assert.equal(refused.ok, false);
  assert.equal(refused.error?.code, 'unknown-panel');
  await converged([main, second], 4);

  // both windows submit at once: one global order, identical results
  const burst = (offset: number) =>
    `(async () => { let ok = 0; for (let i = 0; i < 25; i++) { const x = 0.2 + ((i * 7 + ${offset}) % 6) / 10; const r = await dock.host.submit({ type: 'resize', split: 's1', sizes: [x, 1 - x] }); if (r.ok) ok++; } return ok; })()`;
  const [a, b] = await Promise.all([main.eval<number>(burst(0)), second.eval<number>(burst(3))]);
  assert.equal(a + b, 50);
  await converged([main, second], 54);
  if (shots) await main.screenshot(join(shots, '4-main-final.png'));
});
