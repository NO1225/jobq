// Paths that are this user's alone: the worker's home and token file (#119, #130), the server's data
// folder (#141). One helper for both, and one refusal line.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const WIN = process.platform === 'win32';

// Windows: modes mean nothing there; a file or folder takes its parent's ACL (BUILTIN\Users may read
// a PC's second drive, and C:\jobq). p becomes this user's and SYSTEM's alone: its ACL is exactly those
// two, full control (passed down, for a folder), nothing inherited and nobody else (#119 round 2 B2,
// #130): one rule each, passed to everything under a folder as it is (#140). A worker run as SYSTEM is both: one rule. One that is so already is left as it is: setting a
// folder's ACL walks everything under it. What is under it with its own protected ACL keeps that ACL,
// and a walk cut short leaves some of it as it was: a caller names what must be its own (#140). A
// folder is kept only once a walk of it has finished, which leaves .jobq-own-only in it; a walk cut
// short (the 300-s limit, a crash) is done again at the next start (#153).
// By .NET, from Windows PowerShell by its own path (icacls cannot drop the grants others were given),
// every path in one run of it (each start of PowerShell costs most of a second).
const OWN_ONLY_PS = `
$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sys = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
$who = if ($me -eq $sys) { @($me) } else { @($me, $sys) }
foreach ($p in ($env:JOBQ_OWN_ONLY -split "\n")) {
$item = Get-Item -LiteralPath $p -Force
$inh = if ($item.PSIsContainer) { [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
$a = $item.GetAccessControl('Access')
$rules = @($a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
$ok = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.FileSystemRights -eq 'FullControl' -and $_.InheritanceFlags -eq $inh -and $_.PropagationFlags -eq 'None' -and -not $_.IsInherited -and $who -contains $_.IdentityReference })
$mark = if ($item.PSIsContainer) { Join-Path $p '.jobq-own-only' } else { $null }
if ($a.AreAccessRulesProtected -and $rules.Count -eq $who.Count -and $ok.Count -eq $who.Count -and (-not $mark -or (Test-Path -LiteralPath $mark))) { 'kept'; continue }
$acl = if ($item.PSIsContainer) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
$acl.SetAccessRuleProtection($true, $false)
foreach ($s in $who) { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($s, 'FullControl', $inh, 'None', 'Allow'))) }
$item.SetAccessControl($acl)
if ($mark) { [IO.File]::WriteAllText($mark, '') }
'set'
}
`;
// What a worker or the server says when it cannot restrict its paths, and does not start: one line, the
// tool's answer in it.
export const ownOnlyRefusal = (paths, tool, code, out, win = WIN) => `${[paths].flat().join(', ')}: cannot make ${[paths].flat().length > 1 ? 'them' : 'it'} this user's ${win ? "and SYSTEM's " : ''}alone (${tool} ${code}: ${out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' ')})`;
// Linux and macOS: a folder 0700, a file 0600. On macOS an ACL entry (chmod +a) grants on its own,
// whatever the mode: it goes too (#153).
const aclEntries = (p) => process.platform === 'darwin' && /^\s*\d+: /m.test(execFileSync('/bin/ls', ['-lde', p], { encoding: 'utf8' }));
function ownOnlyPosix(paths) {
  return paths.map((p) => {
    try {
      const want = fs.statSync(p).isDirectory() ? 0o700 : 0o600;
      const acl = aclEntries(p);
      if ((fs.statSync(p).mode & 0o777) === want && !acl) return 'kept';
      fs.chmodSync(p, want);
      if (acl) execFileSync('/bin/chmod', ['-N', p]);
      return 'set';
    } catch (e) {
      throw new Error(ownOnlyRefusal(paths, 'chmod', e.code, e.message, false));
    }
  });
}
// What it did to each path, in order: 'kept' (so already) or 'set'.
export async function ownOnly(...paths) {
  if (!WIN) return ownOnlyPosix(paths);
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = await new Promise((resolve) => {
    const p = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', OWN_ONLY_PS], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000, killSignal: 'SIGKILL', env: { ...process.env, JOBQ_OWN_ONLY: paths.join('\n') } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => resolve({ code: -1, out: String(e) }));
    p.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
  const done = r.out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^(kept|set)$/.test(l));
  if (r.code !== 0 || done.length !== paths.length) throw new Error(ownOnlyRefusal(paths, 'powershell', r.code, r.out));
  return done;
}
