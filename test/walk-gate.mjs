// For the worker tests (review of #230, M2): a worker started with --import of a data: URL that
// registers this file as its module hooks gets this file's ownOnly in place of ownonly.mjs's. It holds
// the walk while the gate file (WALK_GATE) is there, says it has begun (<gate>.walking), then walks.
import fs from 'node:fs';
export async function resolve(spec, ctx, next) {
  if (spec === './ownonly.mjs' && ctx.parentURL?.endsWith('/worker.mjs')) return next(import.meta.url, ctx);
  return next(spec, ctx);
}
export async function ownOnly(...paths) {
  const gate = process.env.WALK_GATE;
  fs.writeFileSync(gate + '.walking', '');
  while (fs.existsSync(gate)) await new Promise((r) => setTimeout(r, 50));
  return (await import('../ownonly.mjs')).ownOnly(...paths);
}
