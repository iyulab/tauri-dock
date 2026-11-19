import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, type App, type Page } from './cdp.ts';

/** Where `cargo build` in the example puts its binary when nothing redirects it. */
const exampleTarget = fileURLToPath(new URL('../../../examples/basic/src-tauri/target', import.meta.url));
/** Where the example binary is built; override with `DOCK_EXAMPLE_EXE`, or `CARGO_TARGET_DIR` when the build was redirected. */
export const exe = process.env['DOCK_EXAMPLE_EXE'] ?? join(process.env['CARGO_TARGET_DIR'] ?? exampleTarget, 'debug', 'dock-basic-example.exe');
export const shots = process.env['DOCK_E2E_SHOTS'];
export const runnable = process.platform === 'win32' && existsSync(exe);

/** The example app, started for real, and the windows it has opened (by label). */
export class Session {
  readonly windows = new Map<string, Page>();
  readonly #seen = new Set<string>();
  readonly app: App;

  private constructor(app: App) {
    this.app = app;
  }

  static async start(env: Record<string, string> = {}): Promise<Session> {
    return new Session(await launch(exe, env));
  }

  /** Waits for the window with this label to have joined the workspace and returns its page. */
  async window(label: string, timeoutMs = 20000): Promise<Page> {
    const known = this.windows.get(label);
    if (known) return known;
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      for (const info of await this.app.pages()) {
        if (this.#seen.has(info.id)) continue;
        const page = await this.app.page((p) => p.id === info.id, label);
        const name = await page.eval<string | null>('window.dock?.host?.label ?? null').catch(() => null);
        if (name === null) continue; // not ready yet: look again next round
        this.#seen.add(info.id);
        this.windows.set(name, page);
        if (name === label) return page;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`no window ${label}`);
  }

  /** The labels of the windows that are open now, according to the app. */
  async labels(): Promise<string[]> {
    const main = await this.window('main');
    return main.eval<string[]>(`dock.host.transport.rootWindows().then((all) => all.map((w) => w.label))`);
  }

  stop(): void {
    for (const page of this.windows.values()) page.close();
    this.app.stop();
  }
}

export const stateOf = (page: Page) => page.eval<string>('JSON.stringify(dock.host.store.getState())');
export const seqOf = (page: Page) => page.eval<number>('dock.host.seq');
export const tabs = (page: Page) => page.eval<string[]>(`[...dock.element.shadowRoot.querySelectorAll('.tab .label')].map((n) => n.textContent)`);

/** With `DOCK_E2E_TRACE` set, prints how long each step of a test took, so a slow or stuck run can be told apart. */
const traceFrom = Date.now();
export const lap = (what: string): void => {
  if (process.env['DOCK_E2E_TRACE']) console.error(`[e2e +${((Date.now() - traceFrom) / 1000).toFixed(1)}s] ${what}`);
};
