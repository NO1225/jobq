import { draw, pollMs } from './template.mjs';

export function start(win) {
  const doc = win.document;
  const main = doc.querySelector('main');
  const status = doc.querySelector('[role=status]');
  let version, pending, client, serverClock, reloading = false, fresh = null;
  // How fresh the page is (#175), by the browser's wall clock: its last answer, a 304 too; amber past
  // 15 s. Not a monotonic clock: that stops while a phone sleeps, and it would wake saying "7 s ago".
  // A clock set back says 0 s.
  const ago = () => {
    const el = doc.querySelector('.ago');
    if (!el || fresh == null) return;
    const s = Math.max(0, Math.round((win.Date.now() - fresh) / 1000));
    el.textContent = `updated ${s < 60 ? `${s} s` : `${Math.round(s / 60)} m`} ago`;
    el.classList.toggle('warn', s > 15);
  };

  async function refresh(force = false) {
    if (reloading || doc.hidden || (pending && !force)) return;
    pending?.abort();
    const request = pending = new AbortController();
    const query = new URLSearchParams(win.location.search);
    query.delete('since');
    if (version) query.set('since', version);
    let problem = serverClock ? `server not answering since ${serverClock}` : 'server not answering';
    try {
      const res = await win.fetch('/api/view?' + query, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]),
      });
      if (res.status !== 304) {
        if (!res.ok) throw Error(res.status);
        problem = 'invalid JSON from server';
        const v = await res.json();
        if (pending !== request) return;
        problem = 'cannot display the queue';
        if (client && client !== v.client) {
          reloading = true;
          win.location.reload();
          return;
        }
        client = v.client;
        serverClock = v.clock;
        draw(main, v);
        version = v.version;
      }
      if (pending === request) { fresh = win.Date.now(); ago(); }
      if (pending === request && status.textContent) status.textContent = '';
    } catch {
      if (pending === request) status.textContent = problem;
    } finally {
      if (pending === request) pending = null;
    }
  }

  doc.addEventListener('visibilitychange', () => {
    if (!doc.hidden) return ago(), refresh(true); // woken: how old it is, at once
    pending?.abort();
    pending = null;
  });
  main.addEventListener('submit', e => {
    e.preventDefault();
    const query = new URLSearchParams();
    for (const [key, value] of new win.FormData(e.target)) if (value) query.set(key, value);
    win.history.replaceState(null, '', query.size ? '?' + query : win.location.pathname);
    version = null;
    refresh(true);
  });
  main.addEventListener('click', async e => {
    const b = e.target.closest('[data-post]');
    if (!b || b.disabled || (b.dataset.ask && !win.confirm(b.dataset.ask))) return;
    b.disabled = true;
    try {
      const r = await win.fetch(b.dataset.post, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10000) });
      if (!r.ok) win.alert((await r.text()) || 'failed');
    } catch (error) {
      win.alert(String(error));
    } finally {
      b.disabled = b.matches('.current, .waiting');
      refresh(true);
    }
  });
  win.setInterval(() => (ago(), refresh()), pollMs);
  refresh();
}
