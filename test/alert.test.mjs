// The server wakes somebody when jobq stands still: once per event, and never says where it sends that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { world, SEC, MIN } from './world.mjs';

const GONE = ['10.0.0.1:8800'];
const SECRET = 'a-secret-path';

/** A server that waits to be woken: what it was told; `status` is its answer. */
async function bell(t, w) {
  const b = { told: [], status: 200 };
  const srv = http.createServer(async (req, res) => {
    let s = '';
    for await (const c of req) s += c;
    b.told.push({ url: req.url, ...JSON.parse(s) });
    res.writeHead(b.status).end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  fs.writeFileSync(path.join(w.data, 'alert.txt'), `http://127.0.0.1:${srv.address().port}/${SECRET}\n`);
  return b;
}
/** `ms` go by, looked at every 5 s as the server does; the machines beat if `beats`. */
async function pass(w, ms, missing, beats) {
  for (let t = 0; t < ms; t += 5 * SEC) {
    w.T += 5 * SEC;
    if (beats) await w.beat('m1', []);
    w.q.tick(missing);
    await w.q.alerted();
  }
}

test('cut off from its own address for 5 minutes: one message, also when the address comes back for 15 seconds', async (t) => {
  const said = [];
  const w = await world(t, { log: (l) => said.push(l) });
  const b = await bell(t, w);
  await w.on('m1');
  for (let i = 0; i < 2; i++) await w.submit({ lane: 'secret-lane', key: `k${i}` });
  await pass(w, 5 * MIN - 5 * SEC, GONE);
  assert.deepEqual(b.told, []);
  await pass(w, 5 * SEC, GONE);
  assert.equal(b.told.length, 1);
  assert.match(b.told[0].text, /^jobq stands still since \d\d:\d\d: the server's own address is gone, so no machine reaches it\. 2 jobs wait, 0 were running\.$/);
  // 31 Dec, 18:29:40: the address was there for 15 seconds, and gone again. That is the same event.
  await pass(w, 15 * SEC, [], true);
  await pass(w, 20 * MIN, GONE);
  await pass(w, 4 * MIN, [], true);
  await pass(w, 20 * MIN, GONE);
  assert.equal(b.told.length, 1);
  // 5 good minutes end it; the next one is another.
  await pass(w, 5 * MIN, [], true);
  await pass(w, 5 * MIN, GONE);
  assert.equal(b.told.length, 2);
  // Nobody's name in it, and the way to the bell in no log line, nor on the page.
  assert.ok(!JSON.stringify(b.told.map((x) => x.text)).match(/secret-lane|10\.0\.0\.1|t\/repo/));
  assert.ok(said.some((l) => /^alert: told/.test(l)), said.join('\n'));
  assert.ok(!said.join('\n').includes(SECRET));
  assert.ok(!(await w.api('GET', '/api/state')).text.includes(SECRET));
});

test('no machine answers while a job waits: one message; none when no job waits, or every machine is switched off', async (t) => {
  const w = await world(t);
  const b = await bell(t, w);
  await pass(w, 10 * MIN, []); // both machines off, by hand
  await w.on('m1');
  await pass(w, 10 * MIN, []); // silent, and nothing to do
  assert.deepEqual(b.told, []);
  await w.submit();
  await pass(w, 6 * MIN, []);
  assert.equal(b.told.length, 1);
  assert.match(b.told[0].text, /: no machine answers\. 1 job waits, 0 were running\.$/);
});

test('a message that is not taken is tried again each minute until it is, and the log does not say where to', async (t) => {
  const said = [];
  const w = await world(t, { log: (l) => said.push(l) });
  const b = await bell(t, w);
  b.status = 500;
  await pass(w, 8 * MIN, GONE);
  assert.equal(b.told.length, 4); // after 5, 6, 7 and 8 minutes
  b.status = 200;
  await pass(w, 10 * MIN, GONE);
  assert.equal(b.told.length, 5);
  fs.writeFileSync(path.join(w.data, 'alert.txt'), `not-a-url/${SECRET}`);
  await pass(w, 5 * MIN, [], true);
  await pass(w, 6 * MIN, GONE);
  assert.ok(said.some((l) => /^alert: not taken \(500\)/.test(l)), said.join('\n'));
  assert.ok(said.some((l) => /^alert: not taken \(/.test(l) && !/500/.test(l)), said.join('\n'));
  assert.ok(!said.join('\n').includes(SECRET));
});

test('no alert.txt: nobody is told, and the log says so once', async (t) => {
  const said = [];
  const w = await world(t, { log: (l) => said.push(l) });
  await pass(w, 12 * MIN, GONE);
  assert.equal(said.filter((l) => /^alert: jobq stands still since .* And nobody is told: no alert\.txt/.test(l)).length, 1, said.join('\n'));
});
