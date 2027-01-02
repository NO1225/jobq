// Who may open a path on Windows, read back by SID (#119 round 2 B2, #130, #141): this user (ME), SYSTEM
// (S-1-5-18), and the others no path of jobq's may grant: Users, Authenticated Users, Everyone.
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const OTHERS = ['S-1-5-32-545', 'S-1-5-11', 'S-1-1-0'];
export const ME = process.platform === 'win32' ? execFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/"(S-1-[\d-]+)"/)[1] : null;
// The path goes in an environment variable, never in the script: any name, quotes included (#140).
const ps = (script, p) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, JOBQ_ACL_PATH: p } });
export const aclSids = (p) => ps('(Get-Acl -LiteralPath $env:JOBQ_ACL_PATH).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }', p).split(/\r?\n/).filter(Boolean);
// { protected, rules: [{ sid, rights, inherit, propagate, inherited }] }
export const aclRules = (p) => JSON.parse(ps('$a = Get-Acl -LiteralPath $env:JOBQ_ACL_PATH; @{ protected = $a.AreAccessRulesProtected; rules = @($a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { @{ sid = $_.IdentityReference.Value; rights = "$($_.FileSystemRights)"; inherit = "$($_.InheritanceFlags)"; propagate = "$($_.PropagationFlags)"; inherited = $_.IsInherited } }) } | ConvertTo-Json -Depth 3 -Compress', p));
