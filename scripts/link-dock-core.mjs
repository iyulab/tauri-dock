// Until dock-core is published, development uses a local checkout of it: build it and link it into node_modules.
// The checkout is `DOCK_CORE_PATH`, or the sibling directory `../dock-core`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(process.env.DOCK_CORE_PATH ?? join(repo, '..', 'dock-core'));
if (!existsSync(join(source, 'package.json'))) {
  console.error(`no dock-core checkout at ${source}; set DOCK_CORE_PATH`);
  process.exit(1);
}
// Always build: the checkout may have moved to another commit since the last build, and a stale `dist` fails
// later with an unrelated-looking "cannot find module". The build is fast and removes `dist` first.
console.log(`building dock-core at ${source}`);
execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: source, stdio: 'inherit', shell: process.platform === 'win32' });
const scope = join(repo, 'node_modules', '@iyulab');
mkdirSync(scope, { recursive: true });
const target = join(scope, 'dock-core');
rmSync(target, { recursive: true, force: true });
symlinkSync(source, target, 'junction');
console.log(`linked ${target} -> ${source}`);
