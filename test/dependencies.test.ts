import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * Dependency policy as a test, for both halves of the package: the npm side (`package.json`, `package-lock.json`) and the
 * Rust side (`Cargo.toml`, `Cargo.lock`). Anything that appears in a manifest outside the allow-lists below fails here, so
 * adding a dependency is a conscious decision made first, never a side effect of a feature.
 */
const readText = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const readJson = (file: string): Record<string, unknown> => JSON.parse(readText(file)) as Record<string, unknown>;
const names = (value: unknown): string[] => Object.keys((value as object | undefined) ?? {}).sort();

// ── npm ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The two packages this one is built on: the layout engine it joins, and the Tauri JavaScript API. */
const ALLOWED_PEER = ['@iyulab/dock-core', '@tauri-apps/api'];
/** Development tooling: the Tauri API (for types), Node typings, the TypeScript compiler. */
const ALLOWED_DEV = ['@tauri-apps/api', '@types/node', 'typescript'];
/** Packages the allowed tooling itself brings (TypeScript ships its compiler as per-platform packages; the Node typings need one types-only helper). */
const ALLOWED_LOCKED = [
  /^node_modules\/@tauri-apps\/api$/,
  /^node_modules\/typescript$/,
  /^node_modules\/@typescript\/typescript-[a-z0-9-]+$/,
  /^node_modules\/@types\/node$/,
  /^node_modules\/undici-types$/,
];

test('npm: there are no runtime dependencies', () => {
  const pkg = readJson('package.json');
  for (const field of ['dependencies', 'optionalDependencies', 'bundledDependencies']) {
    assert.deepEqual(names(pkg[field]), [], `${field} must stay empty`);
  }
});

test('npm: peer dependencies are the layout engine and the Tauri API, nothing else', () => {
  assert.deepEqual(names(readJson('package.json').peerDependencies), ALLOWED_PEER);
});

test('npm: development dependencies are limited to the allow-list', () => {
  const unexpected = names(readJson('package.json').devDependencies).filter((d) => !ALLOWED_DEV.includes(d));
  assert.deepEqual(unexpected, [], 'a new devDependency needs a decision first');
});

test('npm: the lockfile contains nothing outside the allow-list', () => {
  const packages = Object.keys((readJson('package-lock.json').packages as Record<string, unknown> | undefined) ?? {}).filter((k) => k !== '');
  assert.deepEqual(packages.filter((k) => !ALLOWED_LOCKED.some((re) => re.test(k))), []);
});

// ── Rust ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** crate → the exact feature list it may be declared with. A different feature set changes what the whole app compiles in. */
const ALLOWED_CRATES: Record<string, Record<string, Record<string, readonly string[]>>> = {
  'Cargo.toml': {
    dependencies: { tauri: [], serde: ['derive'], serde_json: ['preserve_order'] },
    'build-dependencies': { 'tauri-plugin': ['build'] },
  },
  'examples/basic/src-tauri/Cargo.toml': {
    dependencies: { tauri: [], 'tauri-plugin-dock': [] },
    'build-dependencies': { 'tauri-build': [] },
  },
};

interface Declared { section: string; crate: string; features: string[]; source: string | null }

/** Reads dependency declarations from a Cargo manifest: `name = "1"`, `name = { version, features, path, git }` and `[dependencies.name]` tables. */
function declared(manifest: string): Declared[] {
  const found: Declared[] = [];
  let section = '';
  let tableCrate: string | null = null;
  const withFeatures = (crate: string, sectionName: string, body: string): Declared => {
    const features = /features\s*=\s*\[([^\]]*)\]/.exec(body)?.[1]?.match(/"([^"]+)"/g)?.map((s) => s.slice(1, -1)) ?? [];
    const source = /\b(git|path|registry)\s*=/.exec(body)?.[1] ?? null;
    return { section: sectionName, crate, features, source };
  };
  const tableBody = new Map<string, string>();
  for (const raw of manifest.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1]!;
      const asTable = /^((?:target\..+\.)?(?:dev-|build-)?dependencies)\.(.+)$/.exec(section);
      tableCrate = asTable ? asTable[2]! : null;
      if (asTable) { section = asTable[1]!; tableBody.set(`${section}::${tableCrate}`, ''); }
      continue;
    }
    if (!/(^|\.)(dev-|build-)?dependencies$/.test(section)) continue;
    if (tableCrate !== null) { tableBody.set(`${section}::${tableCrate}`, `${tableBody.get(`${section}::${tableCrate}`) ?? ''} ${line}`); continue; }
    const entry = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (entry) found.push(withFeatures(entry[1]!, section, entry[2]!));
  }
  for (const [key, body] of tableBody) {
    const [sectionName, crate] = key.split('::') as [string, string];
    found.push(withFeatures(crate, sectionName, body));
  }
  return found;
}

for (const [manifest, allowed] of Object.entries(ALLOWED_CRATES)) {
  test(`rust: ${manifest} declares only the allowed crates, with the allowed features`, () => {
    const all = declared(readText(manifest));
    for (const d of all) {
      const features = allowed[d.section]?.[d.crate];
      assert.ok(features, `${d.section}: "${d.crate}" is not on the allow-list — a new dependency needs a decision first`);
      assert.deepEqual([...d.features].sort(), [...features].sort(), `${d.crate}: features changed`);
      // git and registry sources bypass the crates.io index the lockfile check relies on; a path is only allowed for the plugin itself
      assert.ok(d.source === null || (d.source === 'path' && d.crate === 'tauri-plugin-dock'), `${d.crate}: ${d.source} source is not allowed`);
    }
    // an allowed crate that disappeared is as notable as a new one: it means the list is stale
    const present = new Set(all.map((d) => `${d.section}::${d.crate}`));
    for (const [sectionName, crates] of Object.entries(allowed)) {
      for (const crate of Object.keys(crates)) assert.ok(present.has(`${sectionName}::${crate}`), `${sectionName}: allow-list names "${crate}" but the manifest no longer declares it`);
    }
  });
}

test('rust: no dev-dependencies and no target-specific dependencies are declared', () => {
  for (const manifest of Object.keys(ALLOWED_CRATES)) {
    const text = readText(manifest);
    assert.doesNotMatch(text, /^\s*\[(?:target\.[^\]]+\.)?dev-dependencies/m, `${manifest}: dev-dependencies`);
    assert.doesNotMatch(text, /^\s*\[target\.[^\]]+\.(?:build-)?dependencies/m, `${manifest}: target-specific dependencies`);
  }
});

/** `Cargo.lock` is not committed (the package is a library), so this check runs wherever a build has produced one. */
const lockFile = 'Cargo.lock';
test('rust: the lockfile resolves from the crates.io index only, and the plugin depends on exactly its declared crates', { skip: existsSync(new URL(`../${lockFile}`, import.meta.url)) ? false : 'no Cargo.lock (not committed; run a build first)' }, () => {
  const blocks = readText(lockFile).split(/^\[\[package\]\]\s*$/m).slice(1);
  const packages = blocks.map((b) => ({
    name: /^name = "([^"]+)"/m.exec(b)?.[1] ?? '',
    source: /^source = "([^"]+)"/m.exec(b)?.[1] ?? null,
    // an entry is "name" or "name version" (when two versions of a crate coexist)
    deps: [...(/^dependencies = \[([^\]]*)\]/m.exec(b)?.[1]?.matchAll(/"([^"]+)"/g) ?? [])].map((m) => m[1]!.split(' ')[0]!).sort(),
  }));
  const foreign = packages.filter((p) => p.source !== null && p.source !== 'registry+https://github.com/rust-lang/crates.io-index').map((p) => `${p.name}: ${p.source}`);
  assert.deepEqual(foreign, [], 'every crate must come from the crates.io index');
  const own = packages.find((p) => p.name === 'tauri-plugin-dock');
  assert.ok(own, 'the lockfile does not list the plugin');
  const expected = Object.values(ALLOWED_CRATES['Cargo.toml']!).flatMap((crates) => Object.keys(crates)).sort();
  assert.deepEqual(own.deps, expected);
});
