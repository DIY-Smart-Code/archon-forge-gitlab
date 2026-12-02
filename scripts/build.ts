/**
 * Builds one executable per platform and, with `--checksums`, the `checksums.txt` that
 * `archon plugin add` verifies. Bun cross-compiles every target from one host.
 *
 * Asset names follow Archon's plugin guide: `archon-forge-gitlab-<os>-<arch>`, `.exe` on Windows.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const targets = [
  ['bun-linux-x64', 'linux-x64'],
  ['bun-linux-arm64', 'linux-arm64'],
  ['bun-darwin-x64', 'darwin-x64'],
  ['bun-darwin-arm64', 'darwin-arm64'],
  ['bun-windows-x64', 'windows-x64'],
] as const;

const only = process.argv.find(arg => arg.startsWith('--target='))?.slice('--target='.length);
const dist = join(root, 'dist');
await mkdir(dist, { recursive: true });
const assets: string[] = [];
for (const [target, name] of targets) {
  if (only && only !== name) continue;
  const file = `archon-forge-gitlab-${name}${name.startsWith('windows') ? '.exe' : ''}`;
  const proc = Bun.spawn(
    ['bun', 'build', '--compile', `--target=${target}`, join(root, 'src/plugin.ts'), '--outfile', join(dist, file)],
    { cwd: root, stdout: 'inherit', stderr: 'inherit' }
  );
  if ((await proc.exited) !== 0) throw new Error(`build failed for ${target}`);
  assets.push(file);
  console.log(`built ${file}`);
}

if (process.argv.includes('--checksums')) {
  const lines: string[] = [];
  for (const asset of assets) {
    const hash = new Bun.CryptoHasher('sha256')
      .update(await Bun.file(join(dist, asset)).arrayBuffer())
      .digest('hex');
    lines.push(`${hash}  ${asset}`);
  }
  await writeFile(join(dist, 'checksums.txt'), `${lines.join('\n')}\n`);
  console.log('wrote dist/checksums.txt');
}
