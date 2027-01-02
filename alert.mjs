// Wakes somebody when jobq stands still: one message per event. On 31 December the server was cut off for 28
// minutes, knew it, and nobody saw it.
const TOLD_AFTER = 5 * 60_000; // it stood still so long, all in all: somebody is told
const OVER_AFTER = 5 * 60_000; // it was well so long, without a break: the event is over
const AGAIN = 60_000; // a message that was not taken goes again
const LOOK = 10_000; // the most one look counts for: a PC that slept did not look

/**
 * where(): the address the message goes to, or null. It lets anybody wake somebody, so it is a secret: read when it
 * is needed, never kept, and never in what is said here.
 */
export function alerter({ where, now, say = console.log }) {
  let ev = null; // { since, cut, well, told, next }
  let last = now();
  let sending = null;
  const send = async (e, text) => {
    let why;
    try {
      const url = where();
      if (!url) {
        e.told = true;
        return say(`alert: ${text} And nobody is told: no alert.txt beside jobq.db (docs/server.md, "Waking somebody")`);
      }
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(20_000) });
      if (r.ok) {
        e.told = true;
        return say(`alert: told: ${text}`);
      }
      why = r.status;
    } catch (x) {
      why = x.cause?.code ?? x.code ?? x.name; // never its message: that can hold the address
    }
    say(`alert: not taken (${why}): again in a minute`);
  };
  // One look: `why` it stands still, or null; `jobs()` counts them for the message.
  const look = (why, jobs) => {
    const t = now();
    const ms = Math.min(Math.max(t - last, 0), LOOK);
    last = t;
    if (why) {
      ev ??= { since: t, cut: 0 };
      Object.assign(ev, { why, cut: ev.cut + ms, well: 0 });
    } else if (ev && (ev.well += ms) >= OVER_AFTER) ev = null;
    if (!ev || ev.told || ev.cut < TOLD_AFTER || t < (ev.next ?? 0) || sending) return;
    ev.next = t + AGAIN;
    const { waiting, running } = jobs();
    const since = new Date(ev.since).toTimeString().slice(0, 5);
    sending = send(ev, `jobq stands still since ${since}: ${ev.why}. ${waiting} ${waiting === 1 ? 'job waits' : 'jobs wait'}, ${running} were running.`).finally(() => (sending = null));
  };
  return { look, done: () => sending ?? Promise.resolve() };
}
