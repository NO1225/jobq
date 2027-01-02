// Many secrets found in text at once (#196, #201 review), for a run's log (LogSink: its bytes as latin1)
// and its steps' keys (steps.mjs): an Aho–Corasick automaton over the secrets' UTF-16 code units, no
// regular expression. So no size limit V8 could refuse, the same for one-byte and two-byte text, and
// linear time. Matches are leftmost-longest, as one alternation of the secrets longest first: the
// leftmost start wins, of those starting there the longest, and the next search starts after it.

// A trie of words with failure links. step(state, code) is the next state (the longest end of the text
// read so far that starts a word); out[state] the length of the longest word that ends it (0: none).
function build(words) {
  const top = new Int32Array(65536); // the root's edges: most text never leaves the root
  const edge = new Map(); // state * 65536 + code -> state, for every other state
  const parent = [0], code = [0], depth = [0], end = [0];
  for (const w of words) {
    let s = 0;
    for (let i = 0; i < w.length; i++) {
      const c = w.charCodeAt(i);
      let t = s === 0 ? top[c] : (edge.get(s * 65536 + c) ?? 0);
      if (!t) {
        t = parent.length;
        parent.push(s), code.push(c), depth.push(i + 1), end.push(0);
        if (s === 0) top[c] = t;
        else edge.set(s * 65536 + c, t);
      }
      s = t;
    }
    end[s] = w.length;
  }
  const fail = new Int32Array(parent.length);
  const out = new Int32Array(parent.length);
  const step = (s, c) => {
    for (;;) {
      const t = s === 0 ? top[c] : edge.get(s * 65536 + c);
      if (t) return t;
      if (s === 0) return 0;
      s = fail[s];
    }
  };
  // By depth, so a state's failure link is made from ones already made.
  const order = Array.from({ length: parent.length - 1 }, (_, i) => i + 1).sort((a, b) => depth[a] - depth[b]);
  for (const t of order) {
    fail[t] = parent[t] === 0 ? 0 : step(fail[parent[t]], code[t]);
    out[t] = end[t] || out[fail[t]];
  }
  return { step, out, depth: Int32Array.from(depth) };
}

const reversed = (w) => w.split('').reverse().join(''); // by code unit, as the text is read back

export function finder(words) {
  const fwd = build(words);
  const rev = build(words.map(reversed));
  const longest = Math.max(0, ...words.map((w) => w.length));
  // [start, end) of each match in s, in order.
  const spans = (s) => {
    // Read backwards, the reversed words: what ends at i in the reversed text starts at i in s, so
    // best[i] is the longest word that starts at i.
    const best = new Int32Array(s.length);
    let any = false;
    for (let i = s.length - 1, st = 0; i >= 0; i--) {
      st = rev.step(st, s.charCodeAt(i));
      if (st && (best[i] = rev.out[st])) any = true;
    }
    const found = [];
    if (any) for (let i = 0; i < s.length; ) best[i] ? (found.push([i, i + best[i]]), (i += best[i])) : i++;
    return found;
  };
  const replace = (s, by, found = spans(s)) => {
    let o = '';
    let at = 0;
    for (const [i, j] of found) (o += s.slice(at, i) + by), (at = j);
    return found.length ? o + s.slice(at) : s;
  };
  return {
    spans,
    replace,
    // Where the longest end of s that may still grow into a word starts (s.length: none). Only the last
    // `longest` code units can hold it.
    tail(s) {
      let st = 0;
      for (let i = Math.max(0, s.length - longest); i < s.length; i++) st = fwd.step(st, s.charCodeAt(i));
      return s.length - fwd.depth[st];
    },
  };
}
