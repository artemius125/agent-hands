#!/usr/bin/env bash
# Agent Hands: поднимает дисплей, звук и CDP-релей, затем запускает Brave.
#
# Два режима:
#   DISPLAY_MODE=xvfb  — Xvfb + openbox + tint2, программный GL (Mesa llvmpipe).
#   DISPLAY_MODE=gpu   — Weston headless с GL на /dev/dri, Brave через EGL.
set -euo pipefail

PROFILE_DIR="${PROFILE_DIR:-/profile}"
RUN_UID="${RUN_UID:-1000}"
RUN_GID="${RUN_GID:-1000}"
MODE="${DISPLAY_MODE:-xvfb}"
SCREEN="${XVFB_SCREEN:-1680x1050x24}"
SCREEN_W="${SCREEN%%x*}"
SCREEN_REST="${SCREEN#*x}"
SCREEN_H="${SCREEN_REST%%x*}"

# Первый запуск от root: чиним владельца профиля, группы GPU и stale-локи,
# дальше работаем от ubuntu (uid 1000).
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$PROFILE_DIR"
  if find "$PROFILE_DIR" ! -user "$RUN_UID" -print -quit 2>/dev/null | grep -q .; then
    echo "[entrypoint] профиль: выставляю владельца ${RUN_UID}:${RUN_GID}"
    chown -R "${RUN_UID}:${RUN_GID}" "$PROFILE_DIR" 2>/dev/null || true
  fi
  rm -f "$PROFILE_DIR"/SingletonLock "$PROFILE_DIR"/SingletonCookie "$PROFILE_DIR"/SingletonSocket 2>/dev/null || true

  # /dev/dri в контейнере принадлежит группе render с gid хоста.
  # gosu собирает группы из /etc/group, поэтому добавляем ubuntu в группу с этим gid.
  if [ -e /dev/dri/renderD128 ] && [ -n "${RENDER_GID:-}" ]; then
    GPU_GROUP="$(getent group "$RENDER_GID" 2>/dev/null | cut -d: -f1)" || true
    if [ -z "$GPU_GROUP" ]; then
      groupadd -g "$RENDER_GID" hostgpu 2>/dev/null || true
      GPU_GROUP=hostgpu
    fi
    if [ -n "$GPU_GROUP" ]; then
      usermod -aG "$GPU_GROUP" ubuntu 2>/dev/null || true
      echo "[entrypoint] GPU: /dev/dri, группа ${GPU_GROUP} (gid ${RENDER_GID})"
    fi
  fi
  exec gosu ubuntu /entrypoint.sh "$@"
fi

export HOME=/home/ubuntu
export XDG_RUNTIME_DIR=/tmp/runtime-ubuntu
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

# ---------- дисплей ----------
case "$MODE" in
  gpu|wayland)
    [ -e /dev/dri/renderD128 ] || { echo "[entrypoint] GPU-режим: нет /dev/dri/renderD128"; exit 1; }
    command -v weston >/dev/null || { echo "[entrypoint] GPU-режим: нет weston"; exit 1; }
    rm -f "$XDG_RUNTIME_DIR"/wayland-1 "$XDG_RUNTIME_DIR"/wayland-1.lock 2>/dev/null || true
    echo "[entrypoint] Weston headless ${SCREEN_W}x${SCREEN_H}, GL на /dev/dri"
    weston --backend=headless-backend.so --renderer=gl \
      --width="$SCREEN_W" --height="$SCREEN_H" \
      --socket=wayland-1 --idle-time=0 >/tmp/weston.log 2>&1 &
    for _ in $(seq 1 80); do
      [ -S "$XDG_RUNTIME_DIR/wayland-1" ] && break
      sleep 0.1
    done
    [ -S "$XDG_RUNTIME_DIR/wayland-1" ] || { echo "[entrypoint] Weston не поднялся:"; cat /tmp/weston.log; exit 1; }
    if grep -qiE 'llvmpipe|swrast' /tmp/weston.log; then
      echo "[entrypoint] GPU-режим: Weston откатился на программный рендер"; cat /tmp/weston.log; exit 1
    fi
    export WAYLAND_DISPLAY=wayland-1
    MODE_FLAGS=(--ozone-platform=wayland --use-gl=angle --use-angle=gl-egl --ignore-gpu-blocklist)
    ;;
  xvfb|*)
    rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 2>/dev/null || true
    echo "[entrypoint] Xvfb :99 ${SCREEN}"
    Xvfb :99 -screen 0 "$SCREEN" -nolisten tcp -nolisten unix >/tmp/xvfb.log 2>&1 &
    for _ in $(seq 1 50); do
      xdpyinfo -display :99 >/dev/null 2>&1 && break
      sleep 0.1
    done
    if ! xdpyinfo -display :99 >/dev/null 2>&1; then
      echo "[entrypoint] Xvfb не поднялся:"; cat /tmp/xvfb.log; exit 1
    fi
    export DISPLAY=:99
    export LIBGL_ALWAYS_SOFTWARE=1

    # Без WM/панели availHeight == screen.height и окно занимает экран пиксель-в-пиксель.
    command -v openbox >/dev/null || { echo "[entrypoint] нет openbox"; exit 1; }
    openbox >/tmp/openbox.log 2>&1 &
    sleep 0.6
    command -v tint2 >/dev/null || { echo "[entrypoint] нет tint2"; exit 1; }
    tint2 >/tmp/tint2.log 2>&1 &
    sleep 0.6
    MODE_FLAGS=(--ozone-platform=x11 --use-gl=angle --use-angle=gl --ignore-gpu-blocklist)
    ;;
esac

# ---------- звук ----------
# Свой PulseAudio с null-sink/source: иначе enumerateDevices() пуст,
# а AudioContext падает на 44100 Гц.
pulseaudio -n --exit-idle-time=-1 \
  --load="module-native-protocol-unix socket=/tmp/pulse-socket auth-anonymous=1" \
  --load="module-null-sink sink_name=speakers rate=48000 channels=2 sink_properties=device.description=Speakers" \
  --load="module-null-source source_name=microphone rate=48000 channels=1" \
  --load="module-always-sink" >/tmp/pulse.log 2>&1 &
export PULSE_SERVER=unix:/tmp/pulse-socket
for _ in $(seq 1 40); do
  pactl info >/dev/null 2>&1 && break
  sleep 0.1
done
if ! pactl info >/dev/null 2>&1; then
  echo "[entrypoint] PulseAudio не поднялся:"; cat /tmp/pulse.log; exit 1
fi

# ---------- CDP ----------
# Brave слушает CDP только на 127.0.0.1. Для агента и просмотрщика — релей
# внутри docker-сети. В LAN порт не публикуется.
if [ -n "${CDP_RELAY_PORT:-}" ]; then
  echo "[entrypoint] CDP relay container:${CDP_RELAY_PORT} -> 127.0.0.1:9222"
  socat TCP-LISTEN:"${CDP_RELAY_PORT}",fork,reuseaddr TCP:127.0.0.1:9222 >/tmp/socat.log 2>&1 &
fi

echo "[entrypoint] браузер: Brave (${MODE})"
exec /opt/brave.com/brave/brave "${MODE_FLAGS[@]}" "$@"
