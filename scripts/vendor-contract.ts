/**
 * Copies `@archon/forge` and the `@archon/paths` package it depends on out of Archon at the
 * commit pinned in `archon-contract.json`, so this repository builds without a clone of Archon.
 *
 * Neither package is published to npm. The copy is generated, never hand-edited: `--check`
 * re-derives it and fails when the committed copy differs from the pin, so a stale vendor tree
 * cannot pass CI.
 */
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

interface ContractPin {
  repository: string;
  commit: string;
  tag: string;
  protocol: number;
  packages: string[];
}

const root = join(import.meta.dir, '..');
const check = process.argv.includes('--check');
const pin = JSON.parse(await readFile(join(root, 'archon-contract.json'), 'utf8')) as ContractPin;
if (!/^[0-9a-f]{40}$/.test(pin.commit)) {
  throw new Error(`archon-contract.json must pin a full commit, not "${pin.commit}"`);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed: ${err.trim()}`);
  return out.trim();
}

const work = join(root, '.contract');
const checkout = join(work, 'archon');
await mkdir(checkout, { recursive: true });
// Ask only a checkout that has its own `.git`: otherwise git walks up into this plugin's
// repository and the fetch below would go to the plugin's own remote.
const isRepo = await stat(join(checkout, '.git')).then(
  () => true,
  () => false
);
const head = isRepo ? await git(checkout, 'rev-parse', 'HEAD').catch(() => '') : '';
if (head !== pin.commit) {
  if (!isRepo) {
    await rm(checkout, { recursive: true, force: true });
    await mkdir(checkout, { recursive: true });
    await git(checkout, 'init', '-q');
    await git(checkout, 'remote', 'add', 'origin', pin.repository);
  }
  // Fetch the tag, not the bare commit: GitHub can refuse a by-SHA fetch ("not our ref").
  // The tag is then held to the pinned commit, so a moved tag fails instead of vendoring other code.
  await git(checkout, 'fetch', '-q', '--depth', '1', 'origin', `refs/tags/${pin.tag}`);
  const fetched = await git(checkout, 'rev-parse', 'FETCH_HEAD^{commit}');
  if (fetched !== pin.commit) {
    throw new Error(`tag ${pin.tag} is ${fetched}, not the pinned commit ${pin.commit}`);
  }
  await git(checkout, 'checkout', '-q', pin.commit);
}

/** Left out because they need the Archon monorepo to run. */
const omitted = (path: string): boolean =>
  path.endsWith('.test.ts') ||
  path.endsWith('.spec.ts') ||
  /(^|\/)(fixtures|scripts)(\/|$)/.test(path) ||
  path === 'bunfig.toml' ||
  path === 'tsconfig.json';

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(relative(dir, full).split('\\').join('/'));
    }
  }
  await walk(dir);
  return out.sort();
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false
  );
}

let drift = false;
for (const dir of pin.packages) {
  const name = dir.split('/').pop() ?? dir;
  const from = join(checkout, dir);
  const to = join(root, 'vendor', name);
  const staged = join(work, `staged-${name}`);
  await rm(staged, { recursive: true, force: true });
  await mkdir(staged, { recursive: true });
  for (const part of ['src', 'schema']) {
    if (await exists(join(from, part))) await cp(join(from, part), join(staged, part), { recursive: true });
  }
  for (const file of await listFiles(staged)) {
    if (omitted(file)) await rm(join(staged, file), { force: true });
  }
  const manifest = JSON.parse(await readFile(join(from, 'package.json'), 'utf8')) as Record<string, unknown>;
  delete manifest.scripts;
  delete manifest.devDependencies;
  delete manifest.testGroups;
  await writeFile(join(staged, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  if (check) {
    const want = await listFiles(staged);
    const have = (await exists(to)) ? await listFiles(to) : [];
    const differs = [
      ...want.filter(f => !have.includes(f)).map(f => `missing ${f}`),
      ...have.filter(f => !want.includes(f)).map(f => `extra ${f}`),
    ];
    for (const file of want.filter(f => have.includes(f))) {
      const [a, b] = await Promise.all([readFile(join(staged, file)), readFile(join(to, file))]);
      if (!a.equals(b)) differs.push(`changed ${file}`);
    }
    if (differs.length > 0) {
      drift = true;
      console.error(`vendor/${name} does not match ${pin.commit}:\n  ${differs.join('\n  ')}`);
    }
  } else {
    await rm(to, { recursive: true, force: true });
    await mkdir(join(root, 'vendor'), { recursive: true });
    await cp(staged, to, { recursive: true });
    console.log(`vendored ${dir} -> vendor/${name}`);
  }
}

const provenance = `# Vendored Archon packages

\`@archon/forge\` (the forge plugin contract) and \`@archon/paths\` are not published to npm, so
they are copied here from [Archon](${pin.repository.replace(/\.git$/, '')}) (MIT, Copyright (c) Cole Medin):

- Tag: \`${pin.tag}\`
- Commit: \`${pin.commit}\`
- Forge plugin protocol: \`${pin.protocol}\`

Generated by \`scripts/vendor-contract.ts\` from \`archon-contract.json\`. Do not edit by hand:
\`bun run vendor:check\` re-derives the copy and fails when it differs from the pin.

Left out because they need the Archon monorepo: tests, \`fixtures/\`, \`scripts/\`,
\`bunfig.toml\` and \`tsconfig.json\`.

To move the pin, set the new commit, tag and protocol in \`archon-contract.json\` and run
\`bun run vendor\`. A protocol change needs a plugin release: host and plugin must speak the same one.
`;

if (check) {
  const current = await readFile(join(root, 'vendor', 'VENDORED.md'), 'utf8').catch(() => '');
  if (current !== provenance) {
    drift = true;
    console.error('vendor/VENDORED.md does not match the pin');
  }
  if (drift) process.exit(1);
  console.log('vendor/ matches the pin');
} else {
  await writeFile(join(root, 'vendor', 'VENDORED.md'), provenance);
}
