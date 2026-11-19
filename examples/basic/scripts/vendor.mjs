// The example page loads its libraries as plain files, without a bundler: build them and copy them next to the page.
// Needs the dependencies installed in the repository root (`npm install`, `npm run link:dock-core`).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const vendor = join(here, '..', 'ui', 'vendor');

execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: repo, stdio: 'inherit', shell: process.platform === 'win32' });
rmSync(vendor, { recursive: true, force: true });
mkdirSync(vendor, { recursive: true });
cpSync(join(repo, 'dist-js'), join(vendor, 'tauri-dock'), { recursive: true });
cpSync(join(repo, 'node_modules', '@iyulab', 'dock-core', 'dist'), join(vendor, 'dock-core'), { recursive: true });
cpSync(join(repo, 'node_modules', '@tauri-apps', 'api'), join(vendor, 'tauri-api'), { recursive: true });
console.log(`vendored into ${vendor}`);
