#!/usr/bin/env bash
# Installs or updates wsl-mcp for the current user:  bash install.sh
# Options:
#   --autostart      keep WSL running and start it with Windows (otherwise it asks)
#   --no-autostart   do not ask about autostart
#   --no-connect     do not continue with "wsl-mcp connect"
set -euo pipefail
SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
APP="$HOME/.local/share/wsl-mcp"
CONF="$HOME/.config/wsl-mcp"
UNITS="$HOME/.config/systemd/user"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\nwsl-mcp install: %s\n' "$*" >&2; exit 1; }

autostart=ask connect=yes
for a in "$@"; do
  case "$a" in
    --autostart) autostart=yes ;;
    --no-autostart) autostart=no ;;
    --no-connect) connect=no ;;
    *) die "unknown option: $a" ;;
  esac
done
# Started through the MCP server's own run tool: continue outside it, because the restart below would stop this script.
if grep -q '/wsl-mcp\.service' /proc/self/cgroup 2>/dev/null; then
  systemd-run --user --collect --quiet --unit=wsl-mcp-install --setenv=WSL_DISTRO_NAME="${WSL_DISTRO_NAME:-}" bash "$SRC/install.sh" "$@" --no-connect
  echo "Installing in the background. The server restarts in a moment. Log: journalctl --user -u wsl-mcp-install -o cat"
  exit 0
fi
tty=no; if [ -t 0 ] && [ -t 1 ]; then tty=yes; fi

[ -z "${SUDO_USER:-}" ] || die "run it as your normal user, without sudo."
for c in curl tar sha256sum; do command -v "$c" >/dev/null || die "$c is missing. Run: sudo apt install -y curl tar coreutils"; done
if [ ! -d /run/systemd/system ]; then
  die 'systemd is off in this WSL distro. Turn it on:
  1. Run:  printf "\n[boot]\nsystemd=true\n" | sudo tee -a /etc/wsl.conf
  2. In Windows PowerShell, run:  wsl --shutdown
  3. Open WSL again and re-run this installer.'
fi
systemctl --user show-environment >/dev/null 2>&1 || die "your systemd user session is not running. In Windows PowerShell run: wsl --shutdown   Then open WSL and try again."
if [ -f "$UNITS/wsl-mcp.service" ] && ! grep -q '.local/share/wsl-mcp' "$UNITS/wsl-mcp.service"; then
  die "a different wsl-mcp service already exists: $UNITS/wsl-mcp.service. Remove it first."
fi
case "$(uname -m)" in
  x86_64) node_arch=x64 cf_arch=amd64 ;;
  aarch64|arm64) node_arch=arm64 cf_arch=arm64 ;;
  *) die "unsupported CPU: $(uname -m)" ;;
esac

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$APP" "$CONF" "$UNITS" "$HOME/.local/bin"
chmod 700 "$CONF"

# ---- Node.js 22+: the system's, if it sits at a stable path; otherwise a private copy
node_ok() { [ -x "$1" ] && "$1" -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' 2>/dev/null; }
if ! node_ok "$APP/node"; then
  rm -f "$APP/node"
  sys=$(readlink -f "$(command -v node || echo /none)" || true)
  case "$sys" in /usr/*|/opt/*) ;; *) sys='' ;; esac
  if [ -n "$sys" ] && node_ok "$sys"; then
    ln -s "$sys" "$APP/node"
  else
    say "Downloading Node.js"
    base=https://nodejs.org/dist/latest-v24.x
    read -r sum file < <(curl -fsSL "$base/SHASUMS256.txt" | grep " node-v[0-9.]*-linux-$node_arch.tar.gz$") || die "could not find a Node.js download"
    curl -fL --progress-bar -o "$tmp/node.tgz" "$base/$file"
    echo "$sum  $tmp/node.tgz" | sha256sum -c --quiet || die "the Node.js download is damaged"
    tar -xzf "$tmp/node.tgz" -C "$tmp" --strip-components=2 "${file%.tar.gz}/bin/node"
    install -m 755 "$tmp/node" "$APP/node"
  fi
fi

# ---- cloudflared: latest official release, checked against the digest GitHub publishes
if curl -fsSL -o "$tmp/cf.json" https://api.github.com/repos/cloudflare/cloudflared/releases/latest; then
  read -r url sum < <("$APP/node" -e '
    const a = JSON.parse(require("fs").readFileSync(process.argv[1])).assets.find((x) => x.name === process.argv[2]);
    console.log(a.browser_download_url, String(a.digest || "").replace(/^sha256:/, ""));' "$tmp/cf.json" "cloudflared-linux-$cf_arch")
  if [ ! -x "$APP/cloudflared" ] || ! echo "$sum  $APP/cloudflared" | sha256sum -c --status 2>/dev/null; then
    say "Downloading cloudflared"
    curl -fL --progress-bar -o "$tmp/cloudflared" "$url"
    echo "$sum  $tmp/cloudflared" | sha256sum -c --quiet || die "the cloudflared download is damaged"
    install -m 755 "$tmp/cloudflared" "$APP/cloudflared"
  fi
elif [ ! -x "$APP/cloudflared" ]; then
  die "could not reach GitHub to download cloudflared. Try again later."
fi

# ---- files, settings, services
say "Installing wsl-mcp"
for f in server.mjs wsl-mcp windows-autostart.ps1 systemd/wsl-mcp.service systemd/wsl-mcp-tunnel.service; do
  [ -f "$SRC/$f" ] || die "$f is missing next to install.sh. Extract the whole zip first."
  tr -d '\r' < "$SRC/$f" > "$tmp/f" # in case a Windows tool changed the line endings
  case "$f" in
    systemd/*) install -m 644 "$tmp/f" "$UNITS/${f#systemd/}" ;;
    *) install -m 755 "$tmp/f" "$APP/$f" ;;
  esac
done
echo 'no-autoupdate: true' > "$APP/cloudflared.yml"
ln -sfn "$APP/wsl-mcp" "$HOME/.local/bin/wsl-mcp"
if [ ! -f "$CONF/config.env" ]; then
  port=8765 # WSL distros share their ports, so take the first free one
  while (: < "/dev/tcp/127.0.0.1/$port") 2>/dev/null; do port=$((port + 1)); done
  (umask 077; printf 'WSL_MCP_PORT=%s\nWSL_MCP_PUBLIC_URL=\nTUNNEL_ID=\n' "$port" > "$CONF/config.env")
fi
. "$CONF/config.env"

systemctl --user daemon-reload
systemctl --user enable wsl-mcp 2>/dev/null
systemctl --user restart wsl-mcp
if [ -n "$TUNNEL_ID" ] || [ -z "$WSL_MCP_PUBLIC_URL" ]; then
  systemctl --user enable wsl-mcp-tunnel 2>/dev/null
  systemctl --user start wsl-mcp-tunnel # an update leaves a running tunnel, and so its address, alone
fi
if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]; then
  loginctl enable-linger 2>/dev/null || { say "Allowing the services to start on their own (needs your Linux password)"; sudo loginctl enable-linger "$(id -un)"; } \
    || echo "Could not enable lingering: the server only runs while a WSL window is open."
fi
"$APP/wsl-mcp" _wait || true

# ---- autostart
if [ -n "${WSL_DISTRO_NAME:-}" ]; then
  if [ "$autostart" = ask ] && [ "$tty" = yes ]; then
    echo
    echo "Windows shuts WSL down soon after you close its last window, and then Gemini loses the connection."
    read -r -p "Keep WSL running in the background and start it with Windows? [Y/n] " answer
    if [[ $answer == [nN]* ]]; then autostart=no; else autostart=yes; fi
  fi
  if [ "$autostart" = yes ]; then "$APP/wsl-mcp" autostart on || echo "Autostart failed. Try later: wsl-mcp autostart on"; fi
  if [ "$autostart" = ask ]; then echo "To keep WSL running in the background: wsl-mcp autostart on"; fi
fi

say "Installed"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "Open a new terminal to use the wsl-mcp command (until then: ~/.local/bin/wsl-mcp)." ;; esac
if [ "$connect" = yes ] && [ "$tty" = yes ]; then "$APP/wsl-mcp" connect
else "$APP/wsl-mcp" status; echo "Next: wsl-mcp connect"; fi
