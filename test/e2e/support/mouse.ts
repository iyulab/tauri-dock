import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

/**
 * The operating system's own mouse, driven from a resident PowerShell: it moves the real cursor and presses the real
 * left button, which is what a drag across windows needs (no window sees the pointer while another one holds it).
 *
 * This takes the user's mouse, so it is used with care: the caller checks that a press lands on one of the app's own
 * windows, and `restore()` releases the button and puts the cursor back.
 */

const SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Mouse {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
}
"@
[Mouse]::SetProcessDpiAwarenessContext([IntPtr]::new(-4)) | Out-Null
[Console]::Out.WriteLine('ready')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $p = $line.Split(' ')
  switch ($p[0]) {
    'move' { [Mouse]::SetCursorPos([int]$p[1], [int]$p[2]) | Out-Null; [Console]::Out.WriteLine('ok') }
    'down' { [Mouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero); [Console]::Out.WriteLine('ok') }
    'up' { [Mouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero); [Console]::Out.WriteLine('ok') }
    'pos' { $pt = New-Object Mouse+POINT; [Mouse]::GetCursorPos([ref]$pt) | Out-Null; [Console]::Out.WriteLine("$($pt.X) $($pt.Y)") }
    'quit' { break }
  }
}
`;

export class RealMouse {
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  #buffer = '';
  readonly #waiting: Array<(line: string) => void> = [];
  #pressed = false;
  #home: { x: number; y: number } | null = null;

  private constructor(child: ChildProcessByStdio<Writable, Readable, null>) {
    this.#child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.#buffer += chunk;
      for (let i = this.#buffer.indexOf('\n'); i >= 0; i = this.#buffer.indexOf('\n')) {
        const line = this.#buffer.slice(0, i).trim();
        this.#buffer = this.#buffer.slice(i + 1);
        this.#waiting.shift()?.(line);
      }
    });
  }

  static async start(): Promise<RealMouse> {
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', '-'], { stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.write(`${SCRIPT}\n`);
    const mouse = new RealMouse(child);
    await mouse.#answer(new Promise<string>((resolve) => mouse.#waiting.push(resolve)), 'start', 30000);
    mouse.#home = await mouse.position();
    return mouse;
  }

  /** Waits for the driver's answer, but not for ever: a stuck PowerShell must fail the test, not hang the run. */
  #answer(answer: Promise<string>, what: string, ms = 15000): Promise<string> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the mouse driver did not answer "${what}" within ${ms} ms`)), ms);
    });
    return Promise.race([answer, timeout]).finally(() => clearTimeout(timer));
  }

  #send(command: string): Promise<string> {
    return this.#answer(
      new Promise((resolve) => {
        this.#waiting.push(resolve);
        this.#child.stdin.write(`${command}\n`);
      }),
      command,
    );
  }

  async position(): Promise<{ x: number; y: number }> {
    const [x, y] = (await this.#send('pos')).split(' ').map(Number);
    return { x: x ?? 0, y: y ?? 0 };
  }

  async move(x: number, y: number): Promise<void> {
    await this.#send(`move ${Math.round(x)} ${Math.round(y)}`);
  }

  async down(): Promise<void> {
    this.#pressed = true;
    await this.#send('down');
  }

  async up(): Promise<void> {
    await this.#send('up');
    this.#pressed = false;
  }

  /** Releases the button if it is held, puts the cursor back where it was and stops. Always call it. */
  async restore(): Promise<void> {
    if (this.#pressed) await this.up();
    if (this.#home) await this.move(this.#home.x, this.#home.y);
    this.#child.stdin.write('quit\n');
    this.#child.stdin.end();
  }
}
