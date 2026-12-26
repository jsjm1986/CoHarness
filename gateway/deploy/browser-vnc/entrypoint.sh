#!/usr/bin/env bash
set -euo pipefail

DISPLAY_NUM="${DISPLAY_NUM:-:99}"
SCREEN_W="${SCREEN_W:-1440}"
SCREEN_H="${SCREEN_H:-900}"
SCREEN_DEPTH="${SCREEN_DEPTH:-24}"
VNC_PORT="${VNC_PORT:-5900}"
PROFILE_DIR="${PROFILE_DIR:-/profile}"
ENGINE_KIND="${ENGINE_KIND:-camoucat_vnc}"
START_URL="${START_URL:-about:blank}"

export DISPLAY="$DISPLAY_NUM"
mkdir -p "$PROFILE_DIR" /tmp/.X11-unix

rm -f "/tmp/.X${DISPLAY_NUM#:}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM#:}"

Xvfb "$DISPLAY" -screen 0 "${SCREEN_W}x${SCREEN_H}x${SCREEN_DEPTH}" -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!
for _ in $(seq 1 50); do
  if [ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]; then break; fi
  sleep 0.1
done

mkdir -p /root/.config/openbox
cat > /root/.config/openbox/rc.xml <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications>
    <application class="*">
      <decor>no</decor>
      <maximized>yes</maximized>
    </application>
  </applications>
</openbox_config>
EOF
openbox --config-file /root/.config/openbox/rc.xml >/tmp/openbox.log 2>&1 &

VNC_AUTH_ARGS=(-nopw)
if [ -n "${VNC_PASSWORD:-}" ]; then
  x11vnc -storepasswd "$VNC_PASSWORD" /tmp/vncpass >/dev/null 2>&1
  VNC_AUTH_ARGS=(-rfbauth /tmp/vncpass)
fi
x11vnc -display "$DISPLAY" -rfbport "$VNC_PORT" -forever -shared -noxdamage "${VNC_AUTH_ARGS[@]}" -quiet >/tmp/x11vnc.log 2>&1 &
VNC_PID=$!

cleanup() {
  if [ -n "${BROWSER_PID:-}" ] && kill -0 "$BROWSER_PID" 2>/dev/null; then
    xdotool key --clearmodifiers ctrl+q 2>/dev/null || true
    for _ in $(seq 1 25); do
      kill -0 "$BROWSER_PID" 2>/dev/null || break
      sleep 0.2
    done
  fi
  if [ -n "${BROWSER_PID:-}" ] && kill -0 "$BROWSER_PID" 2>/dev/null; then
    kill -TERM "$BROWSER_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$BROWSER_PID" 2>/dev/null || break
      sleep 0.2
    done
  fi
  kill "$VNC_PID" "$XVFB_PID" 2>/dev/null || true
}
trap cleanup SIGTERM SIGINT

if [ "$ENGINE_KIND" = "camoucat_vnc" ]; then
  BIN=""
  for cand in /opt/camoucat/camoucat-bin /opt/camoucat/camoucat /opt/camoucat/camoufox-bin; do
    if [ -x "$cand" ]; then BIN="$cand"; break; fi
  done
  if [ -z "$BIN" ]; then
    echo "[entrypoint] ERROR: no Camoucat binary found in /opt/camoucat" >&2
    exit 1
  fi
  cd /opt/camoucat
  "$BIN" -no-remote -profile "$PROFILE_DIR" "$START_URL" &
  BROWSER_PID=$!
else
  BIN=""
  for cand in /opt/chromium/chrome /opt/chromium/chromium /usr/bin/chromium /usr/bin/google-chrome-stable; do
    if [ -x "$cand" ]; then BIN="$cand"; break; fi
  done
  if [ -z "$BIN" ]; then
    echo "[entrypoint] ERROR: no Chromium binary found for engine=$ENGINE_KIND" >&2
    exit 1
  fi
  EXTRA_ARGS=()
  if [ -n "${CHROMIUM_ARGS_JSON:-}" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] && EXTRA_ARGS+=("$line")
    done < <(printf '%s' "$CHROMIUM_ARGS_JSON" | tr '\037' '\n')
  fi
  "$BIN" --no-sandbox "${EXTRA_ARGS[@]}" &
  BROWSER_PID=$!
fi

wait "$BROWSER_PID"
EXIT_CODE=$?
cleanup
exit "$EXIT_CODE"
