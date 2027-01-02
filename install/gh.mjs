// Install GitHub's release privately. Verify the archive before extracting even one member.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../worker.mjs';

const version = '2.107.0';
const releases = {
  'linux-x64': ['linux_amd64.tar.gz', '3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270'],
  'darwin-arm64': ['macOS_arm64.zip', '91e143fc21df77ec3130b7e68711f71075dd6aae330296f25fc8819a2f574fbe'],
  'win32-x64': ['windows_amd64.zip', 'c3614688f33174151507c695fecdcf6cb66455106a6c6bcd765d6b1ef71c2135'],
};

// The new gh in place of the old, its version beside it. Windows cannot replace an exe that runs.
export function place(from, dest) {
  try {
    fs.renameSync(from, dest);
  } catch (e) {
    if (['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw new Error(`${dest} is in use (a worker runs it): stop the worker and install again`);
    throw e;
  }
  fs.writeFileSync(dest + '.version', version + '\n');
}

export async function install(dir, target, get = fetch) {
  if (!Object.hasOwn(releases, target)) throw new Error('no pinned gh for ' + target);
  const [suffix, digest] = releases[target];
  const binary = target === 'win32-x64' ? 'gh.exe' : 'gh';
  const dest = path.join(dir, binary);
  // The pinned version in place already: kept, no download. One with no version beside it (installed
  // before #100) is fetched again.
  if (fs.existsSync(dest) && fs.existsSync(dest + '.version') && fs.readFileSync(dest + '.version', 'utf8').trim() === version) return;
  const name = 'gh_' + version + '_' + suffix;
  const res = await get('https://github.com/cli/cli/releases/download/v' + version + '/' + name, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error('gh download HTTP ' + res.status);
  const data = Buffer.from(await res.arrayBuffer());
  if (createHash('sha256').update(data).digest('hex') !== digest) throw new Error('gh checksum mismatch for ' + name);
  const member = binary === 'gh.exe' ? 'bin/gh.exe' : name.replace(/\.(zip|tar\.gz)$/, '') + '/bin/gh';
  fs.mkdirSync(dir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(dir, '.gh-'));
  try {
    fs.writeFileSync(path.join(tmp, name), data);
    // macOS and Windows ship bsdtar, including zip support.
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32/tar.exe') : 'tar';
    execFileSync(tar, ['-xf', name, member], { cwd: tmp });
    fs.chmodSync(path.join(tmp, member), 0o755);
    place(path.join(tmp, member), dest);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Where a worker with this config looks for them: the installer's step, and a worker that finds none.
export async function installFor(cfg, get) {
  await install(path.join(cfg.home, 'tools/bin'), process.platform + '-' + process.arch, get);
  if (cfg.runner === 'docker') await install(path.join(cfg.home, 'tools/linux'), 'linux-x64', get);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await installFor(loadConfig(process.argv[2]));
