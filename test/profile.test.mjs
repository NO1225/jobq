// The real-profile guard itself (test/profile.mjs), with a home of its own: a machine may keep its temp
// folder, where the fixtures live, inside its home (a laptop's jobs do, #323).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileGuard } from './profile.mjs';

const { assertNoRealProfile: guard } = profileGuard(['/home/u'], ['/home/u/q/worker/tmp', '/home/u/q/slot']);
const ok = (text) => assert.doesNotThrow(() => guard(text, 'a test'), text);
const leak = (text) => assert.throws(() => guard(text, 'a test'), /a test reached the real profile \(\/home\/u\)/, text);

test('a path in the home is the real profile; one in the fixtures\' temp folder or the code under test is not', () => {
  leak('cat /home/u/.config/gh/hosts.yml');
  leak('HOME=/home/u');
  leak('"/home/u/q/worker/tmpx/a"');
  ok('echo $! > "/home/u/q/worker/tmp/jobq-world-1/pids"');
  ok('/home/u/q/slot/test/x.mjs:12');
  ok('/home/uv/a');
});

// The worker cuts a long command it says at 120 characters and marks the cut with '…' (#323): a cut path
// is the fixtures' when all of it that shows leads to one of their folders.
test('a cut path (…) is a fixture\'s when what shows of it leads to the temp folder; else the real profile (#323)', () => {
  ok('job 1 attempt 1: unit (1 cores) node -e 1 & echo $! > "/home/u/q/…\n2026-12-16T03:17:10.644Z job 1');
  ok('echo > "/home/u/q/worker/tmp/jobq-wor…');
  ok('echo > "/home/u/q/wo…');
  leak('echo > "/home/u/q/x…');
  leak('cat /home/u/.con…');
  leak('echo > "/home/u/q/…" "/home/u/.ssh/id"');
});
