// #339: GPU pages. A machine's GPU draws gpuPages browser pages at once (config, measured; unset:
// none, and its tile says so). A job that wants the GPU states its own pages. --prefers gpu takes a
// free GPU when a machine can start it now with one, else runs at once without; --needs gpu waits for
// its pages. The run learns which by JOBQ_GPU; the page and jobq status say it, and why not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './world.mjs';
import { gpuText } from '../outcome.mjs';

const GPU = { browser: { ok: true, why: 'a stand-in' }, gpu: { ok: true, why: 'a stand-in' } };
const gpuOn = async (w, m) => { await w.api('POST', `/api/machines/${m}/on`); await w.beat(m, [], { caps: GPU }); };

test('#339 the words: with the GPU and its pages, or without and why', () => {
  assert.equal(gpuText({ gpu: 4 }), 'with the GPU (4 pages)');
  assert.equal(gpuText({ gpu: 1 }), 'with the GPU (1 page)');
  assert.equal(gpuText({ gpu: 0, noGpu: { kind: 'full', needs: 4, full: [{ machine: 'pc', taken: 6, max: 8 }, { machine: 'laptop', taken: 8, max: 8 }] } }),
    "without the GPU: the pc's is full (6 of 8 pages taken), the laptop's is full (8 of 8 pages taken); it needs 4");
  assert.equal(gpuText({ gpu: 0, noGpu: { kind: 'none' } }), 'without the GPU: no machine that could start it now has one');
  assert.equal(gpuText({ gpu: 0, noGpu: { kind: 'big', needs: 9, most: 8 } }), 'without the GPU: it needs 9 pages, the most a machine has is 8');
  assert.equal(gpuText({ gpu: 0, noGpu: { kind: 'slow', machine: 'pad', slack: 2 } }), "without the GPU: the pad's is free, but there it would take over 2× as long"); // #377
  assert.equal(gpuText({ gpu: 0, noGpu: { kind: 'slow', machine: 'pc', slack: 1, priority: 'high' } }), "without the GPU: the pc's is free, but there it would end later, and a high priority job never does for one");
  assert.equal(gpuText({}), '');
});

test('#339 a job that wants the GPU states its pages; only gpu is a wish', async (t) => {
  const w = await world(t);
  const refused = async (o) => (await w.submit(o)).json?.error ?? '';
  assert.match(await refused({ prefers: ['gpu'] }), /gpuPages: required with needs gpu or prefers gpu, your own estimate of the browser pages it draws at once/);
  assert.match(await refused({ needs: ['gpu'] }), /gpuPages: required with needs gpu or prefers gpu/);
  assert.match(await refused({ gpuPages: 2 }), /gpuPages: only with needs gpu or prefers gpu/);
  assert.match(await refused({ prefers: ['dotnet'], gpuPages: 2 }), /prefers \(gpu: a GPU when one is free, never waiting for one\): not valid/);
  assert.equal((await w.submit({ prefers: ['gpu'], gpuPages: 2 })).status, 201);
  const j = await w.job(1);
  assert.deepEqual([j.prefers, j.gpuPages], [['gpu'], 2]);
});

test('#339 a claim with the GPU says so, its pages count for the next claim, the state shows them; a GPU with no pages set gives none', async (t) => {
  const w = await world(t, { m1GpuPages: 2, m1Budget: 16 });
  await gpuOn(w, 'm1');
  const a = (await w.submit({ prefers: ['gpu'], gpuPages: 2, cores: 2 })).json.id;
  const b = (await w.submit({ prefers: ['gpu'], gpuPages: 1, cores: 2 })).json.id;
  const c = (await w.submit({ cores: 2 })).json.id;
  const ca = (await w.claim('m1')).json;
  const cb = (await w.claim('m1')).json;
  const cc = (await w.claim('m1')).json;
  assert.deepEqual([ca.id, ca.gpu, cb.id, cb.gpu, cc.id, cc.gpu], [a, true, b, false, c, false]);
  assert.deepEqual([(await w.job(a)).gpu, (await w.job(b)).gpu], [2, 0]);
  const s = (await w.api('GET', '/api/state')).json;
  const m1 = s.machines.find((m) => m.name === 'm1');
  assert.deepEqual([m1.gpuTaken, m1.gpuPages], [2, 2]);
  // A machine that offers a GPU whose pages are not set gives none: a job that needs one waits, and says why.
  const w2 = await world(t);
  await gpuOn(w2, 'm1');
  const d = (await w2.submit({ needs: ['gpu'], gpuPages: 1 })).json.id;
  const s2 = (await w2.api('GET', '/api/state')).json;
  assert.equal(s2.machines.find((m) => m.name === 'm1').gpuPages, null);
  const why = s2.queued.find((j) => j.id === d).place.why;
  assert.ok(why.some((x) => x.machine === 'm1' && x.kind === 'lacks' && x.what === 'has no GPU pages (GPU pages not set)'), JSON.stringify(why));
});
