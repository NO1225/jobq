#!/usr/bin/env bash
# What this machine, or a docker worker's image, offers (#114). The worker runs it on its host, or
# inside its image, and trusts nothing else: one line per check asked,
#   <name> ok <what was found>      or      <name> no <the first piece missing>
# and "env NAME=value" for a tool found on its default path, which a job's env would not name.
# Usage: caps.sh <check>...   (android-sdk browser dotnet gpu pid-namespaces webkit xcode)
set +e
say() { printf '%s %s %s\n' "$1" "$2" "$3"; }
first() { head -n1 | tr -d '\r' | cut -c1-120; }
# Where a reason looked (a folder, a file), the same rule for every check: cut from its start past 60
# characters, so the why (200 at most) keeps what failed (#186, #203). caps.mjs cuts an image tag so too.
at() { if [ ${#1} -le 60 ]; then printf '%s' "$1"; else printf '…%s' "${1: -59}"; fi; }
os=$(uname -s)
# The machine user's home, for the default paths: a job's HOME may be set apart (a Mac's is).
home="${JOBQ_CAPS_HOME:-$HOME}"
# The root of every fixed system path it looks in (WSL's nvidia-smi, a Mac's java_home): / on a machine.
sysroot="${JOBQ_CAPS_SYSROOT:-}"

android() {
  local root="${ANDROID_HOME:-$ANDROID_SDK_ROOT}" unset=
  if [ -z "$root" ]; then
    unset=' (ANDROID_HOME unset)'
    case "$os" in Darwin) root="$home/Library/Android/sdk" ;; MINGW* | MSYS* | CYGWIN*) root="$LOCALAPPDATA/Android/Sdk" ;; *) root="$home/Android/Sdk" ;; esac
  fi
  [ -d "$root" ] || { say android-sdk no "no SDK at $(at "$root")$unset"; return; }
  local adb="$root/platform-tools/adb" e
  [ -e "$adb" ] || adb="$adb.exe"
  [ -e "$adb" ] || { say android-sdk no "no platform-tools/adb in $(at "$root")"; return; }
  # adb that is there but does not run (a broken download, missing libraries) is no SDK a job can use;
  # nor is a file that runs but is not adb (an empty one runs as a script that says nothing).
  e=$("$adb" version 2>&1) || { e=$(printf '%s\n' "$e" | first); say android-sdk no "$(at "$root/platform-tools/adb") version fails${e:+: $e}"; return; }
  case "$e" in 'Android Debug Bridge'*) ;; *) say android-sdk no "$(at "$root/platform-tools/adb") version does not say Android Debug Bridge"; return ;; esac
  local platform tools
  platform=$(ls -d "$root"/platforms/android-* 2>/dev/null | tail -n1)
  [ -n "$platform" ] || { say android-sdk no "no platform in $(at "$root/platforms")"; return; }
  tools=$(ls "$root/build-tools" 2>/dev/null | tail -n1)
  [ -n "$tools" ] || { say android-sdk no "no build-tools in $(at "$root/build-tools")"; return; }
  # The JDK: JAVA_HOME's, else the one on PATH, else (a Mac) java_home's; a Mac's /usr/bin/java
  # is a stub that fails with no JDK.
  local java= jhome=
  if [ -n "$JAVA_HOME" ] && "$JAVA_HOME/bin/java" -version >/dev/null 2>&1; then java="$JAVA_HOME/bin/java"
  elif java -version >/dev/null 2>&1; then java=java
  elif [ "$os" = Darwin ] && jhome=$("$sysroot/usr/libexec/java_home" 2>/dev/null) && "$jhome/bin/java" -version >/dev/null 2>&1; then java="$jhome/bin/java"
  fi
  [ -n "$java" ] || { say android-sdk no "no JDK (java -version fails)"; return; }
  say android-sdk ok "$(at "$root"): ${platform##*/}, build-tools $tools"
  [ -n "$unset" ] && echo "env ANDROID_HOME=$root"
  [ -n "$jhome" ] && echo "env JAVA_HOME=$jhome"
}

# The renderer's name a page's WebGL has in browser $1, on the chip named $2 of WSL's D3D12, asked for as a
# job's browser asks for it (#401); nothing when it has none.
renderer() {
  GALLIUM_DRIVER=d3d12 MESA_D3D12_DEFAULT_ADAPTER_NAME="$2" "$1" --headless --no-sandbox --use-angle=gl-egl --dump-dom \
    'data:text/html,<body><script>g=document.createElement("canvas").getContext("webgl2");e=g&&g.getExtension("WEBGL_debug_renderer_info");document.body.textContent="renderer="+(e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):"")</script>' \
    2>/dev/null | sed -n 's/.*<body>renderer=\([^<]*\).*/\1/p' | first
}
# Playwright's browsers, in $dir; $unset when a job's env does not name the folder.
pwdir() {
  dir="$PLAYWRIGHT_BROWSERS_PATH"
  [ -z "$dir" ] || return 0
  unset=1
  case "$os" in Darwin) dir="$home/Library/Caches/ms-playwright" ;; MINGW* | MSYS* | CYGWIN*) dir="$LOCALAPPDATA/ms-playwright" ;; *) dir="${XDG_CACHE_HOME:-$home/.cache}/ms-playwright" ;; esac
}
browser() {
  local dir= unset= found= fail= good= drew= d bin e at
  pwdir
  # A chromium Playwright installed whole (INSTALLATION_COMPLETE) whose binary runs: --version loads
  # its shared libraries, so a Linux machine without Playwright's install-deps does not pass. Which
  # revision a repo wants is the job's business: one missing its revision installs it itself.
  for d in "$dir"/chromium-* "$dir"/chromium_headless_shell-*; do
    [ -e "$d/INSTALLATION_COMPLETE" ] || continue
    bin=$(find "$d" -maxdepth 5 -type f \( -name chrome -o -name chrome.exe -o -name chrome-headless-shell -o -name chrome-headless-shell.exe \
      -o -name headless_shell -o -name headless_shell.exe -o -name Chromium -o -name 'Google Chrome for Testing' \) 2>/dev/null | head -n1)
    if [ -z "$bin" ]; then e='no browser binary'
    # Windows' chrome.exe has no --version: it opens a browser, or hands the call to one running. It is
    # never run, and never counts: there a headless shell that prints its version proves the browser.
    elif [ "${bin##*/}" = chrome.exe ]; then e='not run: Windows chrome.exe opens a browser; a headless shell proves one'
    elif e=$("$bin" --version 2>&1); then
      if printf '%s\n' "$e" | grep -Eq '[0-9]+\.[0-9]+\.[0-9]+'; then found="$found ${d##*/}" good=$bin; continue; fi
      e='--version printed no version'
    else e=$(printf '%s\n' "$e" | first); e="${e:-$bin --version fails}"
    fi
    [ -n "$fail" ] || fail="${d##*/}: $e"
  done
  if [ -z "$found" ]; then
    if [ -n "$fail" ]; then say browser no "no working Playwright chromium in $(at "$dir") ($fail)"; else say browser no "no Playwright chromium in $(at "$dir")"; fi
    return
  fi
  # #401: the config names the chip browsers draw on here (JOBQ_CAPS_DRAWS). One that draws on another,
  # or in software, is no browser a job gets.
  if [ -n "$JOBQ_CAPS_DRAWS" ]; then
    drew=$(renderer "$good" "$JOBQ_CAPS_DRAWS")
    printf '%s\n' "$drew" | grep -qiF -- "$JOBQ_CAPS_DRAWS" || { say browser no "asked to draw on $JOBQ_CAPS_DRAWS, a browser draws on ${drew:-no chip}"; return; }
  fi
  set -- $found
  say browser ok "$# working in $(at "$dir"):$found${drew:+; draws on $drew}"
  # Found on its default path: a job's HOME may be set apart (a Mac's), so its env names where.
  [ -n "$unset" ] && echo "env PLAYWRIGHT_BROWSERS_PATH=$dir"
}

# WebKit, Safari's engine (#412): Playwright's, started headless as Playwright does (messages on pipes 3 and
# 4) and asked who it is; it ends itself when its input closes. Its files prove nothing: on Linux it needs
# libraries chromium does not.
webkit() {
  local dir= unset= found= fail= d e i out="${TMPDIR:-/tmp}/jobq-webkit.$$"
  pwdir
  for d in "$dir"/webkit-*; do
    [ -e "$d/INSTALLATION_COMPLETE" ] || continue
    if [ ! -x "$d/pw_run.sh" ]; then fail="${fail:-${d##*/}: no pw_run.sh to start it with}"; continue; fi
    rm -f "$out" "$out".*
    # Its input stays open until it answered or ended, 20 s at most. It gets no message to close: with one
    # behind the question, Linux's may end before its answer is out.
    {
      printf '{"id":1,"method":"Playwright.getInfo","params":{}}\0'
      i=0
      while [ ! -s "$out" ] && [ ! -e "$out.end" ] && [ $i -lt 100 ]; do sleep 0.2; i=$((i + 1)); done
    } 2>/dev/null | { "$d/pw_run.sh" --inspector-pipe --headless --no-startup-window 3<&0 4>"$out" </dev/null >"$out.err" 2>&1; : >"$out.end"; }
    if tr '\0' '\n' <"$out" | grep -q '"result":.*"id":1'; then found="$found ${d##*/}"
    else e=$(grep -v '^$' "$out.err" | first); fail="${fail:-${d##*/}: ${e:-it gave no answer}}"
    fi
    rm -f "$out" "$out".*
  done
  if [ -n "$found" ]; then set -- $found; say webkit ok "$# started in $(at "$dir"):$found"
  elif [ -n "$fail" ]; then say webkit no "no Playwright WebKit starts in $(at "$dir") ($fail)"
  else say webkit no "no Playwright WebKit in $(at "$dir")"
  fi
}

dotnet_() {
  command -v dotnet >/dev/null 2>&1 || { say dotnet no 'dotnet not found'; return; }
  local sdks
  sdks=$(dotnet --list-sdks 2>/dev/null | tr -d '\r' | grep -E '^[0-9]')
  [ -n "$sdks" ] || { say dotnet no 'no SDK (dotnet --list-sdks lists none)'; return; }
  say dotnet ok "SDK $(printf '%s\n' "$sdks" | tail -n1 | cut -d' ' -f1)"
}

# A hardware GPU a browser can draw on (#326). NVIDIA's nvidia-smi names one first (WSL's at its fixed
# path). Else WSL's /dev/dxg with Mesa's d3d12 and WSL's libd3d12; else a render node the worker can
# open whose kernel driver is a hardware one with its Mesa driver installed (never llvmpipe or another
# software one). The reason names what is missing.
# The Mesa drivers for a kernel driver: what a hardware GPU needs installed besides the kernel's.
mesa_for() {
  case "$1" in
    i915 | xe) echo 'iris crocus i965' ;; amdgpu) echo radeonsi ;; radeon) echo 'r600 r300 radeonsi' ;; nouveau) echo nouveau ;;
    msm) echo 'msm freedreno' ;; panfrost | panthor) echo 'panfrost panthor' ;; v3d | vc4 | etnaviv | lima | asahi) echo "$1" ;;
  esac
}
mesa_has() { local d; for d in "$sysroot"/usr/lib/*/dri "$sysroot"/usr/lib64/dri "$sysroot"/usr/lib/dri; do [ -e "$d/$1_dri.so" ] && return 0; done; return 1; }
openable() { [ -r "$1" ] && [ -w "$1" ]; }
gpu() {
  if [ "$os" = Darwin ]; then
    local model
    model=$(system_profiler SPDisplaysDataType 2>/dev/null | grep -m1 'Chipset Model:' | sed 's/.*Chipset Model: *//')
    if [ -n "$model" ]; then say gpu ok "$model"; else say gpu no 'no GPU in system_profiler'; fi
    return
  fi
  local nv l nvwhy=
  nv=$(command -v nvidia-smi) || { [ -x "$sysroot/usr/lib/wsl/lib/nvidia-smi" ] && nv="$sysroot/usr/lib/wsl/lib/nvidia-smi"; }
  if [ -n "$nv" ]; then
    l=$("$nv" -L 2>&1 | first)
    case "$l" in GPU\ 0:*) l="${l#GPU 0: }"; say gpu ok "${l% (UUID:*}"; return ;; esac
    nvwhy="nvidia-smi -L: ${l:-no GPU}"
  fi
  local dxg="$sysroot/dev/dxg"
  if [ -e "$dxg" ]; then
    if ! openable "$dxg"; then say gpu no "WSL /dev/dxg is not open to this user (its group: $(stat -c %G "$dxg" 2>/dev/null))"
    elif ! mesa_has d3d12; then say gpu no 'WSL /dev/dxg: no Mesa d3d12 driver (d3d12_dri.so) in /usr/lib/*/dri'
    elif [ ! -e "$sysroot/usr/lib/wsl/lib/libd3d12.so" ]; then say gpu no 'WSL /dev/dxg: no libd3d12.so in /usr/lib/wsl/lib'
    else say gpu ok 'WSL /dev/dxg, Mesa d3d12'
    fi
    return
  fi
  local n name drv want m first=
  for n in "$sysroot"/dev/dri/renderD*; do
    [ -e "$n" ] || continue
    name=${n##*/}
    drv=$(readlink "$sysroot/sys/class/drm/$name/device/driver" 2>/dev/null); drv=${drv##*/}
    local why=
    if [ "$drv" = nvidia ]; then why="$name (nvidia): NVIDIA's driver${nvwhy:+; $nvwhy}"; [ -n "$nvwhy" ] || why="$why, and no nvidia-smi"
    elif ! want=$(mesa_for "$drv") || [ -z "$want" ]; then why="$name (${drv:-no driver}): not a hardware GPU driver"
    elif ! openable "$n"; then why="$name ($drv) is not open to this user (its group: $(stat -c %G "$n" 2>/dev/null))"
    else
      for m in $want; do mesa_has "$m" && { say gpu ok "$name: $drv, Mesa $m"; return; }; done
      set -- $want
      case $# in 1) want=$1 ;; 2) want="$1 or $2" ;; *) want="$1, $2 or $3" ;; esac
      why="$name ($drv): no Mesa driver for it ($want) in /usr/lib/*/dri"
    fi
    [ -n "$first" ] || first=$why
  done
  if [ -n "$first" ]; then say gpu no "$first"
  elif [ -n "$nvwhy" ]; then say gpu no "$nvwhy"
  else say gpu no 'no render node in /dev/dri and no nvidia-smi'
  fi
}

# A Linux pid namespace without root, both common ways: as root in it (unshare -rpf --mount-proc)
# and as the user's own ids (--map-user/--map-group, util-linux 2.38+); a job may use either.
# A container's default seccomp, a host that forbids user namespaces, or an older unshare says no.
pidns() {
  command -v unshare >/dev/null 2>&1 || { say pid-namespaces no 'unshare not found'; return; }
  local e
  if ! e=$(unshare -rpf --mount-proc true 2>&1); then
    say pid-namespaces no "unshare -rpf --mount-proc: $(printf '%s\n' "$e" | first)"; return
  fi
  if ! e=$(unshare --map-user="$(id -u)" --map-group="$(id -g)" -pf --mount-proc true 2>&1); then
    say pid-namespaces no "unshare --map-user --map-group -pf --mount-proc (util-linux 2.38+): $(printf '%s\n' "$e" | first)"; return
  fi
  say pid-namespaces ok 'unshare -rpf and --map-user/--map-group -pf, with --mount-proc, work'
}

xcode() {
  [ "$os" = Darwin ] || { say xcode no 'not a Mac'; return; }
  xcode-select -p >/dev/null 2>&1 || { say xcode no 'xcode-select -p: no developer folder'; return; }
  local v
  v=$(xcodebuild -version 2>&1) || { say xcode no "xcodebuild -version: $(printf '%s\n' "$v" | first)"; return; }
  say xcode ok "$(printf '%s\n' "$v" | first)"
}

for c in "$@"; do
  case "$c" in
    android-sdk) android ;; browser) browser ;; dotnet) dotnet_ ;; gpu) gpu ;; pid-namespaces) pidns ;; webkit) webkit ;; xcode) xcode ;;
    *) say "$c" no 'no such check' ;;
  esac
done
