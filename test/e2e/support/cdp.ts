import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

/**
 * Drives the windows of a running Tauri app (WebView2 on Windows) over the DevTools protocol: evaluates scripts in
 * them, sends real mouse input and takes screenshots. Nothing is installed; Node's own WebSocket and fetch do the work.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface PageInfo {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl: string;
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export class Page {
  readonly info: PageInfo;
  readonly #ws: WebSocket;
  readonly #pending = new Map<number, Pending>();
  #next = 0;

  private constructor(info: PageInfo, ws: WebSocket) {
    this.info = info;
    this.#ws = ws;
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (message.id === undefined) return;
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  static async connect(info: PageInfo): Promise<Page> {
    const ws = new WebSocket(info.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error(`cannot connect to ${info.url}`)), { once: true });
    });
    return new Page(info, ws);
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.#next;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluates an expression in the page and returns its value (awaiting a promise). */
  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.call<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  }

  async waitFor(expression: string, what: string, timeoutMs = 10000): Promise<void> {
    const end = Date.now() + timeoutMs;
    let last: unknown;
    while (Date.now() < end) {
      try {
        last = await this.eval(expression);
        if (last) return;
      } catch (e) {
        last = e;
      }
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${what} (last: ${String(last)})`);
  }

  /** A real click at page coordinates (CSS px). */
  async click(x: number, y: number): Promise<void> {
    await this.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
    await this.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await this.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }

  async screenshot(path: string): Promise<void> {
    const r = await this.call<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(r.data, 'base64'));
  }

  close(): void {
    this.#ws.close();
  }
}

export interface App {
  readonly port: number;
  readonly child: ChildProcess;
  /** The ids of the WebView2 renderer processes of this app's profile (Windows): one per window that has its own. */
  rendererPids(): number[];
  /** Ends a process of this app (a renderer, to see what the app does with a window whose page died). */
  killPid(pid: number): void;
  /** Lists the pages (one per window) the app has open. */
  pages(): Promise<PageInfo[]>;
  /** Waits for a page whose URL matches and which satisfies `ready`, and connects to it. */
  page(predicate: (info: PageInfo) => boolean, what: string, timeoutMs?: number): Promise<Page>;
  stop(): void;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/**
 * Ends every process that still uses `dir` as its browser profile. WebView2 keeps its browser processes alive for a
 * while after the app that started them is gone, and when the app was killed they are orphans that `taskkill /T`
 * (which follows parent links) can no longer reach.
 */
function killProfileUsers(dir: string): void {
  if (process.platform !== 'win32') return;
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*${dir.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore' });
}

export async function launch(exe: string, env: Record<string, string> = {}): Promise<App> {
  if (!existsSync(exe)) throw new Error(`no app at ${exe}; build the example first`);
  const port = await freePort();
  // a profile of its own: another launch's leftovers (or a crashed run's orphans) cannot keep this one from starting
  // (the long form of the path: that is how the browser processes show it in their command line, and `tmpdir()` may give the 8.3 one)
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'tauri-dock-profile-')));
  const child = spawn(exe, [], {
    stdio: 'ignore',
    // the example keeps its layout in the data directory unless told not to: a test starts from the default layout and
    // leaves nothing there, unless it names a state file of its own
    env: { DOCK_EXAMPLE_NO_PERSIST: '1', ...process.env, ...env, DOCK_EXAMPLE_DEBUG_PORT: String(port), DOCK_EXAMPLE_PROFILE_DIR: profile },
  });
  const open: Page[] = [];
  const rendererPids = (): number[] => {
    if (process.platform !== 'win32') return [];
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*--type=renderer*' -and $_.CommandLine -like '*${profile.replace(/'/g, "''")}*' } | ForEach-Object { $_.ProcessId }`;
    const out = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).stdout;
    return out.split(/\s+/).filter(Boolean).map(Number);
  };
  const pages = async (): Promise<PageInfo[]> => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      return ((await r.json()) as PageInfo[]).filter((p) => p.type === 'page');
    } catch {
      return [];
    }
  };
  return {
    port,
    child,
    pages,
    rendererPids,
    killPid: (pid) => void spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' }),
    async page(predicate, what, timeoutMs = 20000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const found = (await pages()).find(predicate);
        if (found) {
          const page = await Page.connect(found);
          open.push(page);
          return page;
        }
        await sleep(100);
      }
      throw new Error(`timed out waiting for ${what}`);
    },
    stop() {
      for (const page of open) page.close();
      if (child.pid !== undefined) {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else child.kill('SIGKILL');
      }
      killProfileUsers(profile);
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
      } catch {
        // a browser process is still exiting and holds a file; the directory is a temporary one, so leaving it behind
        // must not fail a test that has already passed
      }
    },
  };
}
