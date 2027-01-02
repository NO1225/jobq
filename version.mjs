// The jobq commit this process runs (#297), read once at its start: files changed under a running
// process (a deploy without its restart) do not change what it says. A `git archive` writes the
// commit into version.txt (export-subst, .gitattributes); a checkout's version.txt still says
// $Format:%H$, and git names its HEAD. Anything else (a hand copy) is 'unknown', and is flagged.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
export const shaOf = (v) => (typeof v === 'string' && SHA.test(v) ? v : 'unknown');

export function jobqSha(dir) {
  let file = '';
  try {
    file = fs.readFileSync(path.join(dir, 'version.txt'), 'utf8').trim();
  } catch {}
  if (SHA.test(file)) return file;
  const g = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  return g.status === 0 ? shaOf(g.stdout.trim()) : 'unknown';
}

export const JOBQ = jobqSha(path.dirname(fileURLToPath(import.meta.url)));
