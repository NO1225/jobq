// What is wrong with a job's command (one rule for the CLI and the server), or null (#57).
export const CMD_MAX = 8000;
export function cmdProblem(cmd) {
  if (typeof cmd !== 'string' || cmd === '') return 'cmd: missing';
  if (cmd.includes('\0')) return 'cmd: it has a NUL byte';
  if (cmd.length > CMD_MAX) return `cmd: ${cmd.length} characters, the cap is ${CMD_MAX}: put a long script in a file in the commit and run it by path`;
  return null;
}

// A job with no max is stopped at 12 h (#224): by the server while its worker lives, by its run's own
// lead 5 min later when none is left.
export const DEFAULT_MAX = 720;
export const maxOf = (max) => (max > 0 ? max : DEFAULT_MAX);
export const maxWhy = (max) => (max > 0 ? `past its max of ${max} min` : `past its max: ${DEFAULT_MAX / 60} h default (no --max)`);
