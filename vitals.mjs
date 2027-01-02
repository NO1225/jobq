// A machine's vitals: CPU and GPU load and temperature, memory, disk, throttling.
// sample() is quick and never blocks; slow readers (nvidia-smi, which can stall for 20 s or more
// under load in WSL) run in the background and their last reading is used while it is fresh.
import os from 'node:os';
import fs from 'node:fs';
import { execFile } from 'node:child_process';

const run = (cmd, args, timeout = 90_000) =>
  new Promise((resolve) => execFile(cmd, args, { timeout, windowsHide: true }, (err, out) => resolve(err ? null : String(out))));
const num = (s) => (s != null && s !== '' && !Number.isNaN(Number(s)) ? Number(s) : null);
const validTemp = (t) => Number.isFinite(t) && t > 0 && t < 150;
export async function fileTemps(kind, file) {
  if (!file) return { cpuTempWhy: 'no temps file configured' };
  try {
    const age = Date.now() - (await fs.promises.stat(file)).mtimeMs;
    if (age >= (kind === 'windows' ? 90_000 : 60_000)) return { cpuTempWhy: 'temps file stale ' + Math.floor(age / 60000) + ' m' };
    const text = await fs.promises.readFile(file, 'utf8');
    // #99: WSL beside jobq's own Windows writer (temps.ps1) reads its JSON; only the CPU, its swap is the VM's.
    if (kind === 'wsl' && text.trimStart().startsWith('{')) {
      const { cpu_temp } = JSON.parse(text);
      return validTemp(cpu_temp) ? { cpuTemp: cpu_temp } : { cpuTempWhy: 'Core Temp unavailable' };
    }
    if (kind === 'wsl') {
      const v = parseKvTemps(text);
      return validTemp(v.cpuTemp) ? v : { fans: v.fans, cpuTempWhy: 'sensor read failed' };
    }
    const { cpu_temp, swapMB, at } = JSON.parse(text);
    return { ...(at != null ? { at } : {}), swapMB, ...(validTemp(cpu_temp) ? { cpuTemp: cpu_temp } : { cpuTempWhy: 'Core Temp unavailable' }) };
  } catch (e) {
    return { cpuTempWhy: e.code === 'ENOENT' ? 'temps file missing' : 'temps file unreadable' };
  }
}

// #446: when a machine is short of memory, by its own system's word, whoever filled it, and how long it then takes no
// new job. The one place for the three numbers.
export const MEMORY = {
  // macOS' memory pressure: 1 normal, 2 warning, 4 critical. On 29 December 2026 a Mac said critical for as long as its
  // jobs were lost (15:42 to 16:17, 19:37 to 20:14); 2 it says on a working day too.
  pressure: 4,
  // Linux' pressure file, its line "full": the share of the last minute in which nothing could run for want of memory.
  // A laptop had 0.011 at a load of 26, and 0.08 over its worst run of that day.
  stalled: 0.1,
  // Without such a word for this long it takes jobs again: a full Mac jumped between 2 and 4 every few seconds.
  quietMs: 5 * 60_000,
};
export const memoryShort = (v) => v?.memPressure >= MEMORY.pressure || v?.memStall >= MEMORY.stalled;

export function linuxPressure(text) {
  const share = num(text.match(/^full .*\bavg60=([\d.]+)/m)?.[1]);
  return share == null ? {} : { memStall: Math.round(share * 100) / 10_000 };
}

export function linuxMemory(text) {
  const kb = (key) => num(text.match(new RegExp('^' + key + ':\\s+(\\d+)', 'm'))?.[1]);
  const total = kb('MemTotal'), available = kb('MemAvailable'), swap = kb('SwapTotal'), free = kb('SwapFree');
  return {
    ...(total && available != null ? { memUsedPct: Math.round(100 * (1 - available / total)) } : {}),
    ...(swap != null && free != null ? { swapMB: Math.round((swap - free) / 1024) } : {}),
  };
}

export function macMemory(text) {
  const available = num(text?.split('\n')[0].trim());
  const used = text?.match(/\bused\s*=\s*([\d.]+)([KMG])/);
  const pressure = num(text?.trim().split('\n')[2]?.trim());
  return {
    ...(available != null && available >= 0 && available <= 100 ? { memUsedPct: 100 - available } : {}),
    ...(used ? { swapMB: Math.round(Number(used[1]) * ({ K: 1 / 1024, M: 1, G: 1024 })[used[2]]) } : {}),
    ...(pressure != null ? { memPressure: pressure } : {}),
  };
}

// Compare at the sensor cadence. Repeated heartbeats for one sample keep its warning.
export function trackSwap() {
  let previous;
  return (mb) => {
    const growing = Number.isFinite(previous) && Number.isFinite(mb) && mb > previous;
    previous = mb;
    return growing;
  };
}

// read() in the background every ms; get() gives its last value at once. A read still under way
// (a stalled nvidia-smi) is never started a second time.
export function poller(read, ms, initial = null) {
  let last = initial;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const v = await read();
      if (v !== undefined) last = v;
    } catch {
    } finally {
      busy = false;
    }
  };
  tick();
  setInterval(tick, ms).unref();
  return () => last;
}

// Threads busy since the last call (all cores together), from the OS's CPU times.
export function cpuMeter() {
  let last = null;
  return () => {
    const cpus = os.cpus();
    const t = cpus.reduce((a, c) => { for (const [k, v] of Object.entries(c.times)) a[k] = (a[k] ?? 0) + v; return a; }, {});
    const total = Object.values(t).reduce((a, b) => a + b, 0);
    const prev = last;
    last = { total, idle: t.idle };
    if (!prev || total <= prev.total) return { busy: null, threads: cpus.length };
    return { busy: +(((1 - (t.idle - prev.idle) / (total - prev.total)) * cpus.length).toFixed(1)), threads: cpus.length };
  };
}

// nvidia-smi in the background: { gpuTemp, gpuLoad, gpuThrottled } and, #401, gpuMemPct (its
// own memory in use) and gpuClockPct (its clock, of its highest: a load in % says nothing of the speed it is done at), null when older than 5 min.
// The throttle reasons that mean heat or power: HW slowdown, SW thermal, HW thermal, power brake.
const GPU_HOT = 0x08 | 0x20 | 0x40 | 0x80;
export function parseNvidia(out) {
  const [t, u, r, used, total, clock, top] = (out ?? '').split('\n')[0].split(',').map((x) => x.trim());
  if (num(t) == null) return null;
  const pct = (a, b) => (num(b) > 0 && num(a) != null ? Math.round((100 * num(a)) / num(b)) : null);
  return { gpuTemp: num(t), gpuLoad: num(u), gpuMemPct: pct(used, total), gpuClockPct: pct(clock, top), gpuThrottled: r ? (parseInt(r, 16) & GPU_HOT) !== 0 : false };
}
function nvidia(bin) {
  const get = poller(async () => {
    const v = parseNvidia(await run(bin, ['--query-gpu=temperature.gpu,utilization.gpu,clocks_throttle_reasons.active,memory.used,memory.total,clocks.gr,clocks.max.gr', '--format=csv,noheader,nounits']));
    return v ? { ...v, at: Date.now() } : undefined;
  }, 15_000);
  return () => {
    const last = get();
    return last && Date.now() - last.at < 300_000 ? last : {};
  };
}

// A Windows task may write "cpu=74 gpu=0 fan1=2900 fan2=2900" to a temps file (from the vendor's WMI, say).
export function parseKvTemps(text) {
  if (!text) return {};
  const kv = Object.fromEntries(text.split(/\s+/).filter((x) => x.includes('=')).map((x) => x.split('=', 2)));
  const cpu = num(kv.cpu);
  return { cpuTemp: cpu > 0 ? cpu : null, fans: [num(kv.fan1), num(kv.fan2)].filter((x) => x != null) };
}

// Linux: coretemp's hottest sensor, nouveau's GPU sensor, and the throttle counters.
function hwmon() {
  const base = '/sys/class/hwmon';
  const temp = (name) => {
    for (const h of fs.existsSync(base) ? fs.readdirSync(base) : []) {
      let n;
      try {
        n = fs.readFileSync(`${base}/${h}/name`, 'utf8').trim();
      } catch {
        continue;
      }
      if (n !== name) continue;
      const ts = fs.readdirSync(`${base}/${h}`).filter((f) => /^temp\d+_input$/.test(f)).map((f) => num(fs.readFileSync(`${base}/${h}/${f}`, 'utf8').trim()) / 1000);
      return ts.length ? Math.round(Math.max(...ts)) : null;
    }
    return null;
  };
  let lastCount = null;
  const throttles = () => {
    let n = 0;
    try {
      for (const c of fs.readdirSync('/sys/devices/system/cpu').filter((d) => /^cpu\d+$/.test(d)))
        for (const f of ['core_throttle_count', 'package_throttle_count']) n += num(fs.readFileSync(`/sys/devices/system/cpu/${c}/thermal_throttle/${f}`, 'utf8').trim()) ?? 0;
    } catch {}
    const hot = lastCount != null && n > lastCount;
    lastCount = n;
    return hot;
  };
  return () => {
    const read = (name) => { try { return temp(name); } catch { return null; } };
    const t = read('coretemp');
    return { ...(validTemp(t) ? { cpuTemp: t } : { cpuTempWhy: 'no coretemp reading' }), gpuTemp: read('nouveau'), throttled: throttles() };
  };
}

// A Mac: `pmset -g therm` (no sudo) for throttling; smctemp, if built into the lane's tools, for °C.
// Apple silicon prints no CPU_Speed_Limit ("No CPU power status has been recorded"): unknown, null.
export function parsePmset(out) {
  const m = (out ?? '').match(/CPU_Speed_Limit\s*=\s*(\d+)/);
  return m ? Number(m[1]) < 100 : null;
}
export async function macTemp(bin, exec = run) {
  if (!bin) return { cpuTempWhy: 'no smctemp configured' };
  const t = num((await exec(bin, ['-c'], 10_000))?.trim());
  return validTemp(t) ? { cpuTemp: Math.round(t) } : { cpuTempWhy: 'smctemp failed' };
}

export function sourceWarning(cfg) {
  if (cfg.vitals === 'mac' && !cfg.smctemp) return 'no smctemp configured';
  if (['windows', 'wsl'].includes(cfg.vitals) && !cfg.temps) return 'no temps file configured';
}

// none is for workers with sampling disabled (e.g. tests).
export const VITALS = ['wsl', 'windows', 'linux', 'mac', 'none'];
export function makeVitals(kind, opts = {}) {
  if (!VITALS.includes(kind)) throw new Error(`vitals: no kind ${kind} (wsl, windows, linux, mac or none)`);
  if (kind === 'none') return () => ({});
  const cpu = cpuMeter();
  const growing = trackSwap();
  const sample = (read, ms) => poller(async () => {
    const v = await read();
    return { ...v, swapGrowing: growing(v.swapMB) };
  }, ms, {});
  const memory = kind === 'linux' || kind === 'wsl'
    ? sample(async () => {
      const [mem, psi] = await Promise.all(['/proc/meminfo', '/proc/pressure/memory'].map((f) => fs.promises.readFile(f, 'utf8').catch(() => '')));
      return { ...linuxMemory(mem), ...linuxPressure(psi) };
    }, 15_000)
    : kind === 'mac'
      ? sample(async () => macMemory(await run('sysctl', ['-n', 'kern.memorystatus_level', 'vm.swapusage', 'kern.memorystatus_vm_pressure_level'], 10_000)), 15_000)
      // On Windows libuv uses GlobalMemoryStatusEx.ullAvailPhys.
      : () => ({ memUsedPct: Math.round(100 * (1 - os.freemem() / os.totalmem())) });
  // #444: the machine's Playwright browsers, in GB: nothing clears them by itself. A walk over a few GB of
  // files, so seldom; asked again soon until the folder is known.
  let sizedAt = 0;
  const browsersGB = opts.browsers && poller(async () => {
    const dir = opts.browsers();
    if (!dir || Date.now() - sizedAt < 600_000) return undefined;
    const kb = num((await run('du', ['-sk', dir]))?.split('\t')[0]);
    sizedAt = Date.now();
    return kb == null ? undefined : Math.round(kb / 2 ** 20 * 100) / 100;
  }, 5_000);
  let extra;
  if (kind === 'linux') extra = hwmon();
  else if (kind === 'mac') {
    const temp = poller(() => macTemp(opts.smctemp), 15_000, {});
    const thermal = poller(async () => parsePmset(await run('pmset', ['-g', 'therm'], 10_000)), 15_000);
    extra = () => ({ ...temp(), throttled: thermal() });
  } else {
    const gpu = nvidia(kind === 'wsl' ? '/usr/lib/wsl/lib/nvidia-smi' : 'nvidia-smi');
    const temps = poller(() => fileTemps(kind, opts.temps), 5_000, {});
    let last, swapGrowing;
    extra = () => {
      const t = temps();
      if (kind === 'windows' && (!last || t.at !== last.at || t.swapMB !== last.swapMB)) {
        swapGrowing = growing(t.swapMB);
        last = t;
      }
      return { ...t, ...gpu(), swapGrowing, throttled: t.cpuTemp != null ? t.cpuTemp >= 95 : null };
    };
  }
  return () => {
    const c = cpu();
    let diskFreeGB = null;
    try {
      const s = fs.statfsSync(opts.disk ?? os.homedir());
      diskFreeGB = Math.round((s.bavail * s.bsize) / 2 ** 30);
    } catch {}
    const e = extra();
    const v = {
      busy: c.busy, threads: c.threads, ...memory(), diskFreeGB, browsersGB: browsersGB?.() ?? undefined,
      ...(kind === 'windows' ? { swapMB: e.swapMB, swapGrowing: e.swapGrowing } : {}),
      cpuTemp: e.cpuTemp ?? null, cpuTempWhy: e.cpuTemp == null ? e.cpuTempWhy ?? 'waiting for sample' : undefined,
      gpuTemp: e.gpuTemp ?? null, gpuLoad: e.gpuLoad ?? null, gpuMemPct: e.gpuMemPct ?? null, gpuClockPct: e.gpuClockPct ?? null, fans: e.fans,
      // null: the machine does not say (Apple silicon's pmset, a missing temperature file).
      throttled: e.throttled == null && !e.gpuThrottled ? null : !!(e.throttled || e.gpuThrottled),
    };
    for (const k of Object.keys(v)) if (v[k] === undefined) delete v[k];
    return v;
  };
}
