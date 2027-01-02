// The one masker of a run's log and its steps (#196, #201 review): an Aho–Corasick automaton, no
// regular expression, so no secret is too large and two-byte text is the same as one-byte text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finder } from '../mask.mjs';

// What the finder must give: at each place the longest secret that starts there, then on after it.
function leftmostLongest(s, words) {
  const found = [];
  for (let i = 0; i < s.length; ) {
    const n = Math.max(0, ...words.filter((w) => s.startsWith(w, i)).map((w) => w.length));
    if (n) found.push([i, i + n]), (i += n);
    else i++;
  }
  return found;
}

// A small PRNG with a seed: a red names the case it found.
const rand = (seed) => () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);

test('finder: 200 secrets, every one found (#196)', () => {
  const secrets = Array.from({ length: 200 }, (_, i) => `k${String(i).padStart(3, '0')}-` + Buffer.from(`secret number ${i} of the set`).toString('base64').slice(0, 35));
  const f = finder(secrets);
  const text = secrets.map((s, i) => `line ${i} ${s} end`).join('\n');
  assert.equal(f.replace(text, '[secret]'), secrets.map((_, i) => `line ${i} [secret] end`).join('\n'));
  assert.equal(f.spans(text).length, 200);
  assert.equal(finder([]).replace('as it was', '[secret]'), 'as it was');
});

test('finder: secrets of any size in one-byte and two-byte text, none refused (#201 review)', () => {
  // Each made a regular expression V8 refuses, at its first use on two-byte text (a ✓ in a trace).
  const huge = ['Ж' + 'A'.repeat(33000), 'Ж'.repeat(40000), '😀'.repeat(20000), 'A'.repeat(40000)];
  const f = finder([...huge, 'tok-0123456789']);
  for (const s of huge) {
    assert.equal(f.replace(`✓ x ${s} y tok-0123456789`, '[secret]'), '✓ x [secret] y [secret]', s.slice(0, 2));
    assert.equal(f.replace(`x ${s} y`, '[secret]'), 'x [secret] y', s.slice(0, 2));
  }
});

test('finder: leftmost-longest, as a brute-force search finds them, in one-byte and two-byte alphabets (#201 review)', () => {
  // Few letters, so secrets overlap, nest and share starts and ends; the last alphabet has two-byte
  // letters and a surrogate pair's halves, read as code units like the rest.
  const hi = String.fromCharCode(0xd83d), lo = String.fromCharCode(0xde00);
  for (const abc of ['ab', 'abc', `aЖ✓${hi}${lo}`]) {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rand(seed * 7 + abc.length);
      const word = (n) => Array.from({ length: n }, () => abc[Math.floor(r() * abc.length)]).join('');
      const words = Array.from({ length: 1 + Math.floor(r() * 5) }, () => word(1 + Math.floor(r() * 6)));
      const text = word(Math.floor(r() * 60));
      const f = finder(words);
      const want = leftmostLongest(text, words);
      assert.deepEqual(f.spans(text), want, JSON.stringify({ abc, seed, words, text }));
      let o = '', at = 0;
      for (const [i, j] of want) (o += text.slice(at, i) + '#'), (at = j);
      assert.equal(f.replace(text, '#'), o + text.slice(at), JSON.stringify({ abc, seed }));
      // tail: the earliest place whose rest is the start of a secret (text.length: none).
      let tail = text.length;
      for (let i = 0; i < text.length; i++) if (words.some((w) => w.startsWith(text.slice(i)))) { tail = i; break; }
      assert.equal(f.tail(text), tail, JSON.stringify({ abc, seed, words, text }));
    }
  }
});

// docs/worker.md's rule for two secrets that partly overlap: the first to start goes whole, and what of
// the other runs past its end shows. Masking is one search, so no later find cuts an earlier one.
test('finder: of two secrets that partly overlap, the first to start is hidden whole, the rest of the other shows (#201 review)', () => {
  const f = finder(['MIDDLE12345678', 'zzzzMIDDLE12']);
  assert.equal(f.replace('a zzzzMIDDLE12345678 b', '[secret]'), 'a [secret]345678 b');
  // One inside another, or at its start: the outer one goes whole, wherever its own place is.
  const g = finder(['MIDDLE12', 'aaaaMIDD', 'aaaaMIDDLE12bbbb']);
  assert.equal(g.replace('x aaaaMIDDLE12bbbb y MIDDLE12 z aaaaMIDD.', '[secret]'), 'x [secret] y [secret] z [secret].');
});
