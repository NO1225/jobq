// A path with forward slashes: what bash, git, Docker and a run's env are given on every OS (#151: one
// helper for the worker and the cache).
export const posix = (p) => p.replace(/\\/g, '/');
