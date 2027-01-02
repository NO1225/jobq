#!/bin/bash
# Build the pinned reader as the worker user. Leave the config alone until it reads a sensor.
set -euo pipefail
rev=$1 node=$2 config=$3
src=$(mktemp -d)
trap 'rm -rf -- "$src"' EXIT
git -C "$src" init -q
git -C "$src" fetch -q --depth 1 https://github.com/narugit/smctemp.git "$rev"
git -C "$src" checkout -q --detach "$rev"
make -s -C "$src"
cd "$(dirname "$0")"
"$node" --input-type=module - "$config" "$src/smctemp" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { macTemp } from '../vitals.mjs';
const [file, exe] = process.argv.slice(2);
if (!(await macTemp(exe)).cpuTemp) throw new Error('smctemp failed to read the CPU');
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
cfg.smctemp ??= path.join(cfg.home, 'tools/bin/smctemp');
const dest = cfg.smctemp.replace(/^~\//, os.homedir() + '/');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.copyFileSync(exe, dest + '.new');
fs.renameSync(dest + '.new', dest);
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
NODE
